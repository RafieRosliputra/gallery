-- 012_r2_sync.sql — originals in R2, delete outbox, retire-on-change trigger
-- (docs/PLAN-r2-cache.md § 3.1–3.5).
-- Forward-only: never edit after it has been applied; add 013_*.sql instead.

-- R2 key of the original (`o/<hmac>.<ext>`), set when it was pushed. It shares
-- r2_until with the derivatives: one push uploads all three objects.
ALTER TABLE asset ADD COLUMN r2_orig_key text;

-- Keys to remove from R2 (and from the CDN cache). Filled by the trigger below
-- (file changed or deleted on the NAS) and by the expiry job.
CREATE TABLE r2_delete (
  key        text PRIMARY KEY,
  due_at     timestamptz NOT NULL DEFAULT now(),
  attempts   integer NOT NULL DEFAULT 0,
  last_error text
);
CREATE INDEX r2_delete_due_idx ON r2_delete (due_at);

-- A file that changed (new derivative key) or disappeared on the NAS must not
-- stay public in R2: queue its old objects for deletion right away and forget
-- the copy, whatever code path made the change (scanner, moves, admin).
CREATE FUNCTION asset_r2_retire() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.r2_ok OR OLD.r2_until IS NOT NULL OR OLD.r2_orig_key IS NOT NULL)
     AND (NEW.deriv_key IS DISTINCT FROM OLD.deriv_key
          OR (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)) THEN
    INSERT INTO r2_delete (key)
    VALUES ('t/' || OLD.deriv_key || '/300.webp'), ('t/' || OLD.deriv_key || '/1600.webp')
    ON CONFLICT (key) DO UPDATE SET due_at = LEAST(r2_delete.due_at, now());
    IF OLD.r2_orig_key IS NOT NULL THEN
      INSERT INTO r2_delete (key) VALUES (OLD.r2_orig_key)
      ON CONFLICT (key) DO UPDATE SET due_at = LEAST(r2_delete.due_at, now());
    END IF;
    NEW.r2_ok := false;
    NEW.r2_until := NULL;
    NEW.r2_orig_key := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER asset_r2_retire
BEFORE UPDATE OF deriv_key, deleted_at ON asset
FOR EACH ROW EXECUTE FUNCTION asset_r2_retire();
