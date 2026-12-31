"""Command line: python -m penntrack_model {train,evaluate,export,synth,fixtures}.

Run `python -m penntrack_model <command> --help` for each command's options.
"""

from __future__ import annotations

import argparse
import sys
from datetime import datetime, timezone
from pathlib import Path

from penntrack_model import data
from penntrack_model import time as nytime
from penntrack_model.evaluate import NotEnoughData, evaluate, examples, operating_days, write_report
from penntrack_model.export import ExportRefused, export, load_current_model
from penntrack_model.fixtures import write_fixtures
from penntrack_model.holidays import split_holidays
from penntrack_model.keys import LEVELS
from penntrack_model.model import DEFAULT_HALF_LIFE_DAYS, BackoffModel
from penntrack_model.synthetic import DEFAULT_DAYS, DEFAULT_SEED, generate_labels

DEFAULT_REPORT_DIR = Path(__file__).resolve().parent.parent / "reports"  # model/reports

# Exit codes, so the retrain workflow can tell what happened.
EXIT_NOT_ENOUGH_DATA = 2
EXIT_EXPORT_REFUSED = 3


# --- Shared options -----------------------------------------------------------------------


def add_input_options(parser: argparse.ArgumentParser) -> None:
    """--labels or --database-url, plus optional observations."""
    source = parser.add_mutually_exclusive_group()
    source.add_argument(
        "--labels",
        type=Path,
        default=Path("data/labels.csv"),
        help="labels.csv written by `npm run data:export` (default: data/labels.csv)",
    )
    source.add_argument(
        "--database-url",
        help="read track_labels (and track_observations) from Postgres instead; needs the db extra",
    )
    parser.add_argument(
        "--observations",
        type=Path,
        help="observations.csv, to compare the old stub's predictions in the report (optional)",
    )


def add_time_option(parser: argparse.ArgumentParser) -> None:
    """--trained-at, mostly for reproducible runs."""
    parser.add_argument(
        "--trained-at",
        type=nytime.parse_instant,
        help="timestamp to record as trainedAt / report date, e.g. 2026-12-20T03:00:00Z (default: now)",
    )


def add_current_model_option(parser: argparse.ArgumentParser) -> None:
    """--current-model, for the retrain gate (docs/archive/real-data-and-model.md §4.6)."""
    parser.add_argument(
        "--current-model",
        type=Path,
        help="the app's model.json (e.g. src/lib/predict/model.json): re-score it on the same test week "
        "and require the new top-1 to be at least its top-1 minus 0.02; ignored while it is the placeholder",
    )


def half_life(text: str) -> float:
    """--half-life-days: 0 (no decay) or a positive number of days; whole numbers stay ints."""
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a number: {text!r}") from None
    if not value >= 0 or value == float("inf"):
        raise argparse.ArgumentTypeError("must be 0 (no decay) or a positive number of days")
    return int(value) if value == int(value) else value


def add_half_life_option(parser: argparse.ArgumentParser) -> None:
    """--half-life-days: how fast old labels stop counting."""
    parser.add_argument(
        "--half-life-days",
        type=half_life,
        default=DEFAULT_HALF_LIFE_DAYS,
        help=f"a label counts 0.5 ** (age in days / this); 0 turns decay off (default: {DEFAULT_HALF_LIFE_DAYS})",
    )


def load_current(args: argparse.Namespace) -> BackoffModel | None:
    """The model to compare against, if --current-model was given and is trained."""
    if not args.current_model:
        return None
    return load_current_model(args.current_model)


def load_labels(args: argparse.Namespace) -> list[data.Label]:
    """Labels from the chosen source."""
    if args.database_url:
        return data.read_labels_db(args.database_url)
    return data.read_labels_csv(args.labels)


def load_observations(args: argparse.Namespace) -> list[data.Observation] | None:
    """Observations if asked for: from the CSV, or from Postgres when using the database."""
    if args.observations:
        return data.read_observations_csv(args.observations)
    if args.database_url:
        return data.read_observations_db(args.database_url)
    return None


def now() -> datetime:
    """Current time in UTC, to the second."""
    return datetime.now(timezone.utc).replace(microsecond=0)


# --- Commands ---------------------------------------------------------------------------------


def run_train(args: argparse.Namespace) -> int:
    """Fit on all non-holiday labels and print a summary. Writes nothing; use `export` for that."""
    labels, excluded = split_holidays(load_labels(args))
    if excluded:
        print(f"Left out {len(excluded)} labels on holiday operating days (holidays.json)")
    if not labels:
        print("No labels found.", file=sys.stderr)
        return EXIT_NOT_ENOUGH_DATA
    model = BackoffModel.fit(examples(labels), half_life_days=args.half_life_days)
    days = operating_days(labels)
    print(f"Labels: {len(labels)} over {len(days)} operating days ({days[0]} to {days[-1]})")
    if args.half_life_days:
        print(f"Half-life: {args.half_life_days} days, reference date {model.reference_date}")
    else:
        print("Half-life: none (every label counts 1)")
    print(f"Tracks: {', '.join(model.tracks)}")
    for level in LEVELS:
        print(f"  {level:<24} {len(model.counts[level])} keys")
    return 0


def run_evaluate(args: argparse.Namespace) -> int:
    """Hold out the last 7 operating days, print metrics and write the report."""
    try:
        evaluation = evaluate(
            load_labels(args), load_observations(args), load_current(args), half_life_days=args.half_life_days
        )
    except NotEnoughData as error:
        print(f"Not enough data: {error}", file=sys.stderr)
        return EXIT_NOT_ENOUGH_DATA
    report = write_report(evaluation, args.report_dir, args.trained_at or now())
    m = evaluation.metrics
    print(f"top-1 {m.top1:.4f}  top-3 {m.top3:.4f}  log loss {m.log_loss:.4f}  baseline top-1 {m.baseline_top1:.4f}")
    if evaluation.undecayed is not None:
        u = evaluation.undecayed
        print(f"no decay: top-1 {u.top1:.4f}  top-3 {u.top3:.4f}  log loss {u.log_loss:.4f}")
    if evaluation.current is not None:
        print(f"current model.json top-1 on the same week: {evaluation.current.top1:.4f}")
    failures = evaluation.gate_failures()
    print(f"Export gate: {'passed' if not failures else 'failed: ' + '; '.join(failures)}")
    print(f"Report: {report}")
    return 0


def run_export(args: argparse.Namespace) -> int:
    """Evaluate, gate, refit on everything and write model.json + golden.json."""
    try:
        result = export(
            load_labels(args),
            args.out_dir,
            args.trained_at or now(),
            report_dir=args.report_dir,
            observations=load_observations(args),
            current_model=load_current(args),
            half_life_days=args.half_life_days,
        )
    except NotEnoughData as error:
        print(f"Not enough data: {error}", file=sys.stderr)
        return EXIT_NOT_ENOUGH_DATA
    except ExportRefused as error:
        print(f"Export refused: {error}", file=sys.stderr)
        return EXIT_EXPORT_REFUSED
    print(f"Wrote {result.model_path} and {result.golden_path}")
    if result.report_path:
        print(f"Report: {result.report_path}")
    return 0


def run_synth(args: argparse.Namespace) -> int:
    """Write synthetic labels.csv, handy for trying the other commands."""
    labels = generate_labels(seed=args.seed, days=args.days)
    data.write_labels_csv(labels, args.out)
    print(f"Wrote {len(labels)} synthetic labels to {args.out}")
    return 0


def run_fixtures(args: argparse.Namespace) -> int:
    """Regenerate the shared TypeScript fixtures."""
    for path in write_fixtures(args.out):
        print(f"Wrote {path}")
    return 0


# --- Parser -------------------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    """The argparse setup for every command."""
    parser = argparse.ArgumentParser(
        prog="python -m penntrack_model",
        description="Train, evaluate and export the Penn Track track-prediction model.",
    )
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")

    train = commands.add_parser("train", help="fit on all labels and print a summary (writes nothing)")
    add_input_options(train)
    add_half_life_option(train)
    train.set_defaults(handler=run_train)

    evaluation = commands.add_parser(
        "evaluate", help="test on the last 7 operating days and write a report (needs 14+ days)"
    )
    add_input_options(evaluation)
    add_time_option(evaluation)
    add_current_model_option(evaluation)
    add_half_life_option(evaluation)
    evaluation.add_argument(
        "--report-dir", type=Path, default=DEFAULT_REPORT_DIR, help="where to write <date>.md (default: model/reports)"
    )
    evaluation.set_defaults(handler=run_evaluate)

    export_parser = commands.add_parser(
        "export", help="evaluate, and if the model beats the baseline, refit on all data and write the files"
    )
    add_input_options(export_parser)
    add_time_option(export_parser)
    add_current_model_option(export_parser)
    add_half_life_option(export_parser)
    export_parser.add_argument("--out-dir", type=Path, required=True, help="where to write model.json and golden.json")
    export_parser.add_argument(
        "--report-dir", type=Path, default=DEFAULT_REPORT_DIR, help="where to write <date>.md (default: model/reports)"
    )
    export_parser.set_defaults(handler=run_export)

    synth = commands.add_parser("synth", help="write deterministic synthetic labels.csv")
    synth.add_argument("--out", type=Path, default=Path("data/labels.csv"), help="output path (default: data/labels.csv)")
    synth.add_argument("--seed", type=int, default=DEFAULT_SEED, help=f"random seed (default: {DEFAULT_SEED})")
    synth.add_argument("--days", type=int, default=DEFAULT_DAYS, help=f"operating days (default: {DEFAULT_DAYS})")
    synth.set_defaults(handler=run_synth)

    fixtures = commands.add_parser("fixtures", help="regenerate tests/fixtures/model/{model,golden,keys}.json")
    fixtures.add_argument("--out", type=Path, required=True, help="e.g. ../tests/fixtures/model")
    fixtures.set_defaults(handler=run_fixtures)

    return parser


def main(argv: list[str] | None = None) -> int:
    """Parse arguments and run the chosen command."""
    args = build_parser().parse_args(argv)
    return args.handler(args)


if __name__ == "__main__":
    sys.exit(main())
