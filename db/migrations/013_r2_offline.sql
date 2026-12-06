-- 013_r2_offline.sql — R2 serves the gallery and its ZIPs while the NAS is off
-- (docs/PLAN-r2-cache.md § 3.6).
-- Forward-only: never edit after it has been applied; add 014_*.sql instead.

-- Size and CRC-32 of the original as pushed to R2: the Worker writes a stored
-- (uncompressed) ZIP straight from R2 without reading any file twice.
ALTER TABLE asset ADD COLUMN orig_size bigint;
ALTER TABLE asset ADD COLUMN orig_crc32 bigint;

-- Last pushed version of each offline object (album/client manifest, web shell).
CREATE TABLE r2_offline (
  key        text PRIMARY KEY,
  hash       text NOT NULL,
  pushed_at  timestamptz NOT NULL DEFAULT now()
);
