import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { WorkerUploadConfig } from '../config.js';
import { hashPassword } from './passwords.js';

export const RESET_TTL_MINUTES = 30;
/** Sends per admin per hour; earlier links stay valid, so a flood cannot lock the admin out. */
export const RESET_MAX_PER_HOUR = 3;

export type SendResetMail = (to: string, token: string) => Promise<void>;

function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Returns a raw token for the email, or null when the admin is missing or over the limit. */
export async function createPasswordReset(pool: Pool, username: string): Promise<string | null> {
  const token = randomBytes(32).toString('base64url');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The row lock makes the hourly limit hold under concurrent requests.
    const admin = await client.query<{ id: string }>('SELECT id FROM admin WHERE username = $1 FOR UPDATE', [username]);
    const id = admin.rows[0]?.id;
    let created = false;
    if (id !== undefined) {
      await client.query("DELETE FROM password_reset WHERE admin_id = $1 AND created_at < now() - interval '1 day'", [id]);
      const inserted = await client.query(
        `INSERT INTO password_reset (token_hash, admin_id, expires_at)
         SELECT $1, $2, now() + make_interval(mins => $3)
         WHERE (SELECT count(*) FROM password_reset
                WHERE admin_id = $2 AND created_at > now() - interval '1 hour') < $4`,
        [tokenHash(token), id, RESET_TTL_MINUTES, RESET_MAX_PER_HOUR],
      );
      created = inserted.rowCount === 1;
    }
    await client.query('COMMIT');
    return created ? token : null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Uses the link once, sets the password, and signs out every device. False = invalid link. */
export async function consumePasswordReset(pool: Pool, token: string, password: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ admin_id: string }>(
      `UPDATE password_reset SET used_at = now()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING admin_id`,
      [tokenHash(token)],
    );
    const adminId = rows[0]?.admin_id;
    if (adminId === undefined) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query('UPDATE admin SET pw_hash = $2 WHERE id = $1', [adminId, await hashPassword(password)]);
    await client.query('DELETE FROM admin_session WHERE admin_id = $1', [adminId]);
    await client.query('UPDATE password_reset SET used_at = now() WHERE admin_id = $1 AND used_at IS NULL', [adminId]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The Worker owns the message text and link; the NAS only supplies recipient + token. */
export function workerResetMailer(config: WorkerUploadConfig): SendResetMail {
  return async (to, token) => {
    const response = await fetch(`${config.uploadUrl}/_reset-mail`, {
      method: 'POST',
      headers: { 'X-Upload-Secret': config.secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, token }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`worker reset mail failed: ${response.status}`);
  };
}
