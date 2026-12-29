-- 014_password_reset.sql — single-use admin password reset links.
-- Only sha256(token) is stored; the raw token exists only in the email.
CREATE TABLE password_reset (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  admin_id   bigint NOT NULL REFERENCES admin (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

CREATE INDEX password_reset_admin_id_created_at_idx ON password_reset (admin_id, created_at DESC);
