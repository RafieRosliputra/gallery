-- 011_r2_cache.sql — R2 as an expiring edge cache (docs/PLAN-r2-cache.md).
-- Forward-only: never edit after it has been applied; add 012_*.sql instead.
--
-- r2_until: until when the R2 copy of the derivatives is known to exist.
-- While r2_until > now() the API hands out the CDN URL (no Worker request);
-- otherwise it hands out the origin URL and queues a fresh push.
-- First push of a recent photo lives 60 days, a re-push 30 days.
ALTER TABLE asset ADD COLUMN r2_until timestamptz;

-- Backfill: the bucket was created 2026-11-25 and its lifecycle rule deletes
-- objects at least 60 days after upload, so every object uploaded so far
-- exists until at least 2026-11-25 + 60 days. Safe lower bound.
UPDATE asset
SET r2_until = timestamptz '2026-11-25 00:00:00+00' + interval '60 days'
WHERE r2_ok AND deleted_at IS NULL;

CREATE INDEX asset_r2_until_idx ON asset (r2_until) WHERE r2_until IS NOT NULL;
