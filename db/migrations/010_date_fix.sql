-- 010_date_fix.sql — admin date corrections survive rescans.
-- Forward-only: never edit after it has been applied; add 011_*.sql instead.
-- taken_at_fixed = true: the admin set taken_at (camera clock was wrong);
-- the scanner keeps it even when the file is re-read.
-- taken_at_original keeps the value the camera wrote, for undo.
ALTER TABLE asset ADD COLUMN taken_at_fixed boolean NOT NULL DEFAULT false;
ALTER TABLE asset ADD COLUMN taken_at_original timestamptz;
