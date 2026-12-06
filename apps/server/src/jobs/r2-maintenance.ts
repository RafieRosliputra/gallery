import type { Pool } from 'pg';
import type { Purger } from '../r2/purge.js';
import type { R2Uploader } from '../r2/uploader.js';
import { recordJobError } from './errors.js';

/**
 * R2 is a cache (docs/PLAN-r2-cache.md § 3.4–3.5):
 * - expire: a copy past r2_until is forgotten and its keys go to the outbox;
 * - delete: the outbox (filled by expiry and by the asset_r2_retire trigger
 *   when a file changes or disappears on the NAS) is removed from R2, then the
 *   CDN cache of those URLs is purged.
 */

const EXPIRE_BATCH = 2000;
const DELETE_BATCH = 500;
const MAX_BACKOFF_MINUTES = 60;

/** Moves expired copies to the delete outbox. Returns how many assets expired. */
export async function expireR2Copies(pool: Pool): Promise<number> {
  const { rowCount } = await pool.query(
    `WITH expired AS (
       SELECT id, deriv_key, r2_orig_key FROM asset
       WHERE r2_until IS NOT NULL AND r2_until <= now()
       ORDER BY r2_until
       LIMIT ${EXPIRE_BATCH}
       FOR UPDATE SKIP LOCKED
     ),
     queued AS (
       INSERT INTO r2_delete (key)
       SELECT unnest(
         ARRAY['t/' || deriv_key || '/300.webp', 't/' || deriv_key || '/1600.webp']
         || CASE WHEN r2_orig_key IS NULL THEN ARRAY[]::text[] ELSE ARRAY[r2_orig_key] END
       )
       FROM expired
       ON CONFLICT (key) DO NOTHING
     )
     UPDATE asset a SET r2_ok = false, r2_until = NULL, r2_orig_key = NULL
     FROM expired WHERE a.id = expired.id`,
  );
  return rowCount ?? 0;
}

export interface DeleteResult {
  deleted: number;
  failed: number;
  purged: number;
}

/**
 * Deletes one batch of due outbox keys. Rows stay locked (FOR UPDATE) until the
 * S3 delete finished, so an upload of the same key (processR2Job first deletes
 * its outbox rows) waits for us and lands after the delete.
 */
export async function processR2Deletes(options: {
  pool: Pool;
  uploader: R2Uploader;
  purge?: Purger;
  cdnBase?: string;
  batchSize?: number;
}): Promise<DeleteResult> {
  const result: DeleteResult = { deleted: 0, failed: 0, purged: 0 };
  if (!options.uploader.deleteKeys) return result;

  const client = await options.pool.connect();
  let deletedKeys: string[] = [];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ key: string; attempts: number }>(
      `SELECT key, attempts FROM r2_delete WHERE due_at <= now()
       ORDER BY due_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [options.batchSize ?? DELETE_BATCH],
    );
    if (rows.length === 0) {
      await client.query('COMMIT');
      return result;
    }

    const keys = rows.map((row) => row.key);
    let failed: { key: string; message: string }[];
    try {
      ({ failed } = await options.uploader.deleteKeys(keys));
    } catch (error) {
      failed = keys.map((key) => ({ key, message: (error as Error).message }));
    }
    const failedKeys = new Set(failed.map((entry) => entry.key));
    deletedKeys = keys.filter((key) => !failedKeys.has(key));

    if (deletedKeys.length > 0) {
      await client.query('DELETE FROM r2_delete WHERE key = ANY($1::text[])', [deletedKeys]);
    }
    for (const entry of failed) {
      const attempts = (rows.find((row) => row.key === entry.key)?.attempts ?? 0) + 1;
      const backoff = Math.min(MAX_BACKOFF_MINUTES, 2 ** attempts);
      await client.query(
        `UPDATE r2_delete SET attempts = $2, last_error = $3, due_at = now() + make_interval(mins => $4)
         WHERE key = $1`,
        [entry.key, attempts, entry.message.slice(0, 500), backoff],
      );
    }
    await client.query('COMMIT');
    result.deleted = deletedKeys.length;
    result.failed = failed.length;
    if (failed.length > 0) {
      await recordJobError(options.pool, 'r2-delete', `${failed.length} key(s) failed: ${failed[0]?.message ?? ''}`);
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (options.purge && options.cdnBase && deletedKeys.length > 0) {
    try {
      await options.purge(deletedKeys.map((key) => `${options.cdnBase}/${key}`));
      result.purged = deletedKeys.length;
    } catch (error) {
      // R2 already lost the object; a stale edge copy expires on its own TTL.
      console.error(`r2: ${(error as Error).message}`);
      await recordJobError(options.pool, 'cdn-purge', (error as Error).message);
    }
  }
  return result;
}

export interface R2MaintenanceOptions {
  pool: Pool;
  uploader: R2Uploader;
  purge?: Purger;
  cdnBase?: string;
  /** Outbox poll; deletes of changed/deleted files go out within this. Default 10 s. */
  intervalSeconds?: number;
}

/** Runs expiry + outbox in a loop; never two passes at once. Returns stop(). */
export function startR2Maintenance(options: R2MaintenanceOptions): () => void {
  let running = false;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      const expired = await expireR2Copies(options.pool);
      if (expired > 0) console.info(`r2: ${expired} cached photo(s) expired`);
      // Drain the outbox in batches while there is work.
      for (let pass = 0; pass < 20 && !stopped; pass += 1) {
        const done = await processR2Deletes(options);
        if (done.deleted + done.failed > 0) {
          console.info(`r2: deleted ${done.deleted}, failed ${done.failed}, purged ${done.purged}`);
        }
        if (done.deleted + done.failed < (DELETE_BATCH)) break;
      }
    } catch (error) {
      console.error(`r2 maintenance: ${(error as Error).message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), (options.intervalSeconds ?? 10) * 1000);
  timer.unref();
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
