"""Shared pytest fixtures."""

from __future__ import annotations

import pytest

from penntrack_model.data import Label
from penntrack_model.synthetic import generate_labels


@pytest.fixture(scope="session")
def synthetic_labels() -> list[Label]:
    """The default synthetic data set (28 operating days)."""
    return generate_labels()
