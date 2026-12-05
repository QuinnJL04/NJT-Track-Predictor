-- Ground truth for the track model: the track each NJ Transit train left New York from,
-- taken from the station schedule once the train has departed. One row per train per
-- departure date. Text fields are stored exactly as NJT sent them.
CREATE TABLE IF NOT EXISTS track_labels (
	train_number        text        NOT NULL,
	departure_date      date        NOT NULL, -- New York date of the scheduled departure
	line                text        NOT NULL, -- as received
	line_code           text        NOT NULL, -- lineCodeFor(line)
	destination         text        NOT NULL, -- as received
	scheduled_departure timestamptz NOT NULL,
	track               text        NOT NULL,
	first_captured_at   timestamptz NOT NULL,
	captured_at         timestamptz NOT NULL, -- latest capture; track is last-writer-wins
	PRIMARY KEY (train_number, departure_date)
);
