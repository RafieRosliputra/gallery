import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { r2Key } from '../api/urls.js';
import { MAX_ORIGINAL_BYTES, originalKey, type R2Uploader } from '../r2/uploader.js';
import { resolveInside } from '../scan/paths.js';
import { createBoss, enqueueR2Upload, ensureQueues, QUEUE_R2, QUEUE_THUMB } from './boss.js';
import { recordJobError } from './errors.js';
import { r2TtlSql } from './recency.js';
import { processThumbJob } from './thumb.js';

export interface WorkerOptions {
  databaseUrl: string;
  pool: Pool;
  sourceRoot: string;
  dataDir: string;
  thumbConcurrency: number;
  uploader?: R2Uploader;
  /** R2_KEY_SALT; with an S3 uploader, originals of album photos go to R2 too. */
  r2KeySalt?: string;
}

interface JobData {
  assetId: string;
}

/** Best effort: macOS may deny lowering the priority (EPERM) and Windows has no nice. */
function lowerProcessPriority(): void {
  try {
    os.setPriority(19);
  } catch (error) {
    console.warn(`worker: could not lower process priority: ${(error as Error).message}`);
  }
}

export async function startWorker(options: WorkerOptions): Promise<PgBoss> {
  lowerProcessPriority();
  const boss = createBoss(options.databaseUrl);
  await boss.start();
  await ensureQueues(boss);

  await boss.work<JobData>(
    QUEUE_THUMB,
    { batchSize: 1, localConcurrency: options.thumbConcurrency, pollingIntervalSeconds: 0.5 },
    async (jobs) => {
      const job = jobs[0];
      if (!job) return;
      const result = await processThumbJob({
        pool: options.pool,
        sourceRoot: options.sourceRoot,
        dataDir: options.dataDir,
        assetId: job.data.assetId,
      });
      if (result && options.uploader) {
        // Every new thumbnail goes up to R2, recent or made on demand for an old
        // photo; r2_until decides how long it stays (see recency.ts).
        await options.pool.query('UPDATE asset SET r2_queued_at = now() WHERE id = $1', [job.data.assetId]);
        await enqueueR2Upload(boss, job.data.assetId);
      }
    },
  );

  if (options.uploader) {
    const uploader = options.uploader;
    await boss.work<JobData>(QUEUE_R2, { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 0.5 }, async (jobs) => {
      const job = jobs[0];
      if (!job) return;
      await processR2Job({
        pool: options.pool,
        uploader,
        dataDir: options.dataDir,
        sourceRoot: options.sourceRoot,
        assetId: job.data.assetId,
        ...(options.r2KeySalt ? { r2KeySalt: options.r2KeySalt } : {}),
      });
    });
  } else {
    console.info('r2: disabled (R2_MODE=off); uploads are skipped');
  }

  return boss;
}

export interface R2JobOptions {
  pool: Pool;
  uploader: R2Uploader;
  dataDir: string;
  sourceRoot: string;
  assetId: string;
  r2KeySalt?: string;
}

/**
 * One push = both derivatives and, for a photo that is in at least one album
 * (and when originals are enabled), the original. All three share r2_until,
 * so the derivatives are always uploaded again with it: their bucket safety
 * rule then never deletes them before r2_until.
 */
export async function processR2Job(options: R2JobOptions): Promise<void> {
  const { pool, uploader } = options;
  const { rows } = await pool.query<{
    id: string;
    deriv_key: string;
    thumb_ok: boolean;
    path: string;
    mime: string;
    in_album: boolean;
  }>(
    `SELECT a.id, a.deriv_key, a.thumb_ok, a.path, a.mime,
            EXISTS (SELECT 1 FROM album al WHERE a.folder_id IN (SELECT s.fid FROM album_scope(al.id) s)) AS in_album
     FROM asset a WHERE a.id = $1 AND a.deleted_at IS NULL`,
    [options.assetId],
  );
  const asset = rows[0];
  if (!asset || !asset.thumb_ok) return;

  const sourceFile = resolveInside(options.sourceRoot, asset.path);
  const withOriginal =
    Boolean(options.r2KeySalt && uploader.uploadOriginal && asset.in_album) &&
    (await stat(sourceFile).then((info) => info.size <= MAX_ORIGINAL_BYTES).catch(() => false));
  const origKey = withOriginal ? originalKey(options.r2KeySalt ?? '', asset.deriv_key, asset.path) : null;
  const keys = [r2Key(asset.deriv_key, '300'), r2Key(asset.deriv_key, '1600'), ...(origKey ? [origKey] : [])];

  try {
    // A pending delete of the same key (file restored, or re-push right after
    // expiry) must not remove the copy uploaded now. Waits for a delete batch
    // that already holds these rows, so its S3 delete lands before our upload.
    await pool.query('DELETE FROM r2_delete WHERE key = ANY($1::text[])', [keys]);
    await uploader.upload(asset.deriv_key, options.dataDir);
    let origSize: number | null = null;
    let origCrc: number | null = null;
    if (origKey && uploader.uploadOriginal) {
      const body = await readFile(sourceFile);
      origSize = body.byteLength;
      origCrc = crc32(body);
      await uploader.uploadOriginal({
        body,
        key: origKey,
        mime: asset.mime,
        filename: path.posix.basename(asset.path),
      });
    }
    const updated = await pool.query(
      `UPDATE asset SET r2_ok = true, r2_orig_key = $3, orig_size = $4, orig_crc32 = $5,
              r2_until = now() + ${r2TtlSql()}
       WHERE id = $1 AND deriv_key = $2 AND deleted_at IS NULL`,
      [asset.id, asset.deriv_key, origKey, origSize, origCrc],
    );
    if (updated.rowCount === 0) {
      // Changed or deleted on the NAS while uploading: take the new copy down again.
      await pool.query(
        `INSERT INTO r2_delete (key) SELECT unnest($1::text[])
         ON CONFLICT (key) DO UPDATE SET due_at = LEAST(r2_delete.due_at, now())`,
        [keys],
      );
    }
  } catch (error) {
    console.error(`r2: asset ${asset.id} upload failed: ${(error as Error).message}`);
    await recordJobError(pool, 'r2', (error as Error).message, asset.id);
    throw error;
  }
}
