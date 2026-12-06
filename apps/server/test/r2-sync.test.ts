import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { requestR2Pushes } from '../src/api/public.ts';
import { toAssetItem } from '../src/api/rows.ts';
import { loadConfig, loadPurgeConfig, loadR2Config, type R2Config } from '../src/config.ts';
import { expireR2Copies, processR2Deletes } from '../src/jobs/r2-maintenance.ts';
import { processR2Job } from '../src/jobs/worker.ts';
import { createPurger, PURGE_BATCH_SIZE } from '../src/r2/purge.ts';
import {
  attachmentDisposition,
  createS3Uploader,
  originalKey,
  type OriginalUpload,
  type R2Uploader,
} from '../src/r2/uploader.ts';
import { hotAlbumFolders } from '../src/scan/hot-folders.ts';
import { watchFolders } from '../src/scan/watch.ts';
import { derivativeDirectory } from '../src/thumbs/generate.ts';
import { createPool, resetAndMigrate } from './helpers/db.ts';
import { writeJpeg, writeWebp } from './helpers/fixtures.ts';

const SALT = 'test-salt-0123456789';
const CDN = 'https://cdn.example.com';

describe('R2 sync helpers (pure)', () => {
  it('original keys are stable, salted and not derivable from the thumbnail key', () => {
    const key = originalKey(SALT, 'a'.repeat(40), 'Klien Demo/DSC01.JPG');
    expect(key).toMatch(/^o\/[a-f0-9]{40}\.jpg$/);
    expect(key).toBe(originalKey(SALT, 'a'.repeat(40), 'Lain/other-name.jpg'));
    expect(key).not.toContain('a'.repeat(40));
    expect(originalKey('other-salt-0123456789', 'a'.repeat(40), 'x.jpg')).not.toBe(key);
  });

  it('builds an RFC 6266 attachment header', () => {
    expect(attachmentDisposition('DSC01.jpg')).toBe(`attachment; filename="DSC01.jpg"; filename*=UTF-8''DSC01.jpg`);
    expect(attachmentDisposition('Majlis "Konvo" é.jpg')).toBe(
      `attachment; filename="Majlis Konvo _.jpg"; filename*=UTF-8''Majlis%20Konvo%20%C3%A9.jpg`,
    );
  });

  it('exposes the CDN original only while the copy is live', () => {
    const row = {
      id: '1',
      deriv_key: 'b'.repeat(40),
      w: 3,
      h: 2,
      taken_at: null,
      camera: null,
      thumbhash: null,
      mime: 'image/jpeg',
      r2_orig_key: 'o/abc.jpg',
    };
    expect(toAssetItem({ ...row, r2_live: true }, '/s/t', 'album-a', CDN).originalCdn).toBe(`${CDN}/o/abc.jpg`);
    expect(toAssetItem({ ...row, r2_live: false }, '/s/t', 'album-a', CDN).originalCdn).toBeUndefined();
    expect(toAssetItem({ ...row, r2_live: true, r2_orig_key: null }, '/s/t', 'album-a', CDN).originalCdn).toBeUndefined();
  });

  it('validates purge, salt and watch config', () => {
    const base = { DATABASE_URL: 'postgres://x/y_test' };
    expect(loadPurgeConfig({})).toBeUndefined();
    expect(() => loadPurgeConfig({ CF_ZONE_ID: '0'.repeat(32) })).toThrow(/together/);
    expect(() => loadPurgeConfig({ CF_ZONE_ID: 'nope', CF_PURGE_TOKEN: 't' })).toThrow(/CF_ZONE_ID/);
    expect(loadPurgeConfig({ CF_ZONE_ID: 'a'.repeat(32), CF_PURGE_TOKEN: 't' })).toEqual({ zoneId: 'a'.repeat(32), token: 't' });
    expect(() => loadConfig({ ...base, R2_KEY_SALT: 'short' })).toThrow(/R2_KEY_SALT/);
    expect(loadConfig({ ...base, R2_KEY_SALT: SALT }).r2KeySalt).toBe(SALT);
    expect(loadConfig(base).scanWatch).toBe(true);
    expect(loadConfig({ ...base, SCAN_WATCH: '0' }).scanWatch).toBe(false);
  });

  it('purges CDN URLs in batches of 30 with the bearer token', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"success":true}', { status: 200 });
    }) as unknown as typeof fetch;
    const purge = createPurger({ zoneId: 'f'.repeat(32), token: 'secret-token' }, fetchImpl);
    await purge(Array.from({ length: PURGE_BATCH_SIZE + 5 }, (_, index) => `${CDN}/t/${index}`));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(`https://api.cloudflare.com/client/v4/zones/${'f'.repeat(32)}/purge_cache`);
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(String(calls[1]?.init.body)).files).toHaveLength(5);

    const failing = createPurger({ zoneId: 'f'.repeat(32), token: 't' }, (async () =>
      new Response('nope', { status: 403 })) as unknown as typeof fetch);
    await expect(failing([`${CDN}/t/x`])).rejects.toThrow(/403/);
  });

  it('watcher: one plain watch per folder, refreshed set, one scan per burst', async () => {
    vi.useFakeTimers();
    try {
      const listeners = new Map<string, (event: string, filename: string | null) => void>();
      const closed: string[] = [];
      const options: unknown[] = [];
      const watchImpl = ((folder: string, opts: unknown, cb: (event: string, filename: string | null) => void) => {
        options.push(opts);
        listeners.set(folder, cb);
        return Object.assign(new EventEmitter(), { close: () => closed.push(folder) });
      }) as unknown as typeof import('node:fs').watch;
      const sets = [['/src/A', '/src/B'], ['/src/B', '/src/C']];
      const listFolders = vi.fn(async () => sets.shift() ?? ['/src/B', '/src/C']);
      const answers = [false, true];
      const trigger = vi.fn(async () => answers.shift() ?? true);
      const stop = watchFolders({ listFolders, trigger, debounceMs: 1000, retryMs: 500, refreshMs: 60_000, watchImpl });
      await vi.advanceTimersByTimeAsync(0);
      expect([...listeners.keys()]).toEqual(['/src/A', '/src/B']);
      expect(options.every((opt) => !(opt as { recursive?: boolean }).recursive)).toBe(true);

      listeners.get('/src/A')?.('rename', 'a.jpg');
      listeners.get('/src/B')?.('change', 'b.jpg');
      listeners.get('/src/A')?.('rename', '.DS_Store');
      await vi.advanceTimersByTimeAsync(999);
      expect(trigger).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(trigger).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(trigger).toHaveBeenCalledTimes(2);

      listeners.get('/src/B')?.('rename', '.~tmp123');
      listeners.get('/src/B')?.('change', 'c.jpg.part');
      await vi.advanceTimersByTimeAsync(5000);
      expect(trigger).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(closed).toEqual(['/src/A']);
      expect(listeners.has('/src/C')).toBe(true);
      stop();
      expect(closed.sort()).toEqual(['/src/A', '/src/B', '/src/C']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('R2 sync (pg)', () => {
  let pool: Pool;
  let sourceRoot: string;
  let dataDir: string;
  let folderInAlbum = '';
  let folderOutside = '';

  beforeAll(async () => {
    await resetAndMigrate();
    pool = createPool(4);
    sourceRoot = await mkdtemp(path.join(os.tmpdir(), 'r2-sync-src-'));
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'r2-sync-data-'));
    const root = await pool.query<{ id: string }>("INSERT INTO folder (path) VALUES ('.') RETURNING id");
    folderInAlbum = await folder('Tadika Contoh', root.rows[0]?.id ?? '');
    folderOutside = await folder('Lain', root.rows[0]?.id ?? '');
    const client = await pool.query<{ id: string }>(
      "INSERT INTO client (name, slug) VALUES ('Klien Demo', 'klien-demo') RETURNING id",
    );
    const album = await pool.query<{ id: string }>(
      "INSERT INTO album (client_id, title, slug, allow_download) VALUES ($1, 'Konvo', 'tadika-konvo', true) RETURNING id",
      [client.rows[0]?.id],
    );
    await pool.query('INSERT INTO album_folder (album_id, folder_id, recursive) VALUES ($1, $2, true)', [
      album.rows[0]?.id,
      folderInAlbum,
    ]);
  });

  afterAll(async () => {
    await pool?.end();
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM r2_delete');
    await pool.query('DELETE FROM asset');
  });

  async function folder(folderPath: string, parentId: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO folder (path, parent_id) VALUES ($1, $2) RETURNING id',
      [folderPath, parentId],
    );
    return rows[0]?.id ?? '';
  }

  async function asset(
    folderId: string,
    relativePath: string,
    key: string,
    r2: { until: string | null; orig?: string | null },
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO asset (path, folder_id, size, mtime, deriv_key, taken_at, w, h, mime, thumb_ok, r2_ok, r2_until, r2_orig_key)
       VALUES ($1, $2, 100, now(), $3, now(), 3, 2, 'image/jpeg', true, $4, $5, $6) RETURNING id::text AS id`,
      [relativePath, folderId, key, r2.until !== null, r2.until, r2.orig ?? null],
    );
    return rows[0]?.id ?? '';
  }

  async function outbox(): Promise<string[]> {
    const { rows } = await pool.query<{ key: string }>('SELECT key FROM r2_delete ORDER BY key');
    return rows.map((row) => row.key);
  }

  async function r2State(id: string): Promise<{ r2_ok: boolean; r2_until: Date | null; r2_orig_key: string | null }> {
    const { rows } = await pool.query<{ r2_ok: boolean; r2_until: Date | null; r2_orig_key: string | null }>(
      'SELECT r2_ok, r2_until, r2_orig_key FROM asset WHERE id = $1',
      [id],
    );
    const row = rows[0];
    if (!row) throw new Error(`missing asset ${id}`);
    return row;
  }

  it('a changed file queues its old objects for deletion right away', async () => {
    const id = await asset(folderInAlbum, 'Tadika Contoh/a.jpg', '1'.repeat(40), { until: '2999-01-01', orig: 'o/old.jpg' });
    await pool.query('UPDATE asset SET deriv_key = $2 WHERE id = $1', [id, '2'.repeat(40)]);
    expect(await outbox()).toEqual(['o/old.jpg', `t/${'1'.repeat(40)}/1600.webp`, `t/${'1'.repeat(40)}/300.webp`]);
    expect(await r2State(id)).toEqual({ r2_ok: false, r2_until: null, r2_orig_key: null });
  });

  it('a deleted file queues its objects; an asset never pushed queues nothing', async () => {
    const pushed = await asset(folderInAlbum, 'Tadika Contoh/b.jpg', '3'.repeat(40), { until: '2999-01-01' });
    const never = await asset(folderInAlbum, 'Tadika Contoh/c.jpg', '4'.repeat(40), { until: null });
    await pool.query('UPDATE asset SET deleted_at = now() WHERE id = ANY($1::bigint[])', [[pushed, never]]);
    expect(await outbox()).toEqual([`t/${'3'.repeat(40)}/1600.webp`, `t/${'3'.repeat(40)}/300.webp`]);
    // A move (path change, same key) keeps the copy.
    const moved = await asset(folderInAlbum, 'Tadika Contoh/d.jpg', '5'.repeat(40), { until: '2999-01-01' });
    await pool.query("UPDATE asset SET path = 'Tadika Contoh/sub/d.jpg' WHERE id = $1", [moved]);
    expect((await r2State(moved)).r2_ok).toBe(true);
  });

  it('expiry moves past-due copies to the outbox and forgets them', async () => {
    const old = await asset(folderInAlbum, 'Tadika Contoh/e.jpg', '6'.repeat(40), { until: '2000-01-01', orig: 'o/e.jpg' });
    const live = await asset(folderInAlbum, 'Tadika Contoh/f.jpg', '7'.repeat(40), { until: '2999-01-01' });
    expect(await expireR2Copies(pool)).toBe(1);
    expect(await outbox()).toEqual(['o/e.jpg', `t/${'6'.repeat(40)}/1600.webp`, `t/${'6'.repeat(40)}/300.webp`]);
    expect(await r2State(old)).toEqual({ r2_ok: false, r2_until: null, r2_orig_key: null });
    expect((await r2State(live)).r2_ok).toBe(true);
  });

  it('deletes the outbox, purges the CDN and backs off failed keys', async () => {
    await pool.query("INSERT INTO r2_delete (key) VALUES ('t/x/300.webp'), ('t/x/1600.webp'), ('o/bad.jpg')");
    const deleted: string[][] = [];
    const uploader: R2Uploader = {
      upload: async () => [],
      deleteKeys: async (keys) => {
        deleted.push(keys);
        return { failed: [{ key: 'o/bad.jpg', message: 'AccessDenied' }] };
      },
    };
    const purged: string[][] = [];
    const result = await processR2Deletes({
      pool,
      uploader,
      cdnBase: CDN,
      purge: async (urls) => {
        purged.push(urls);
      },
    });
    expect(result).toEqual({ deleted: 2, failed: 1, purged: 2 });
    expect(deleted[0]?.sort()).toEqual(['o/bad.jpg', 't/x/1600.webp', 't/x/300.webp']);
    expect(purged[0]?.sort()).toEqual([`${CDN}/t/x/1600.webp`, `${CDN}/t/x/300.webp`]);
    const { rows } = await pool.query<{ key: string; attempts: number; later: boolean }>(
      'SELECT key, attempts, due_at > now() AS later FROM r2_delete',
    );
    expect(rows).toEqual([{ key: 'o/bad.jpg', attempts: 1, later: true }]);
    // Not due yet: nothing happens.
    expect(await processR2Deletes({ pool, uploader })).toEqual({ deleted: 0, failed: 0, purged: 0 });
  });

  it('a push uploads derivatives + original for album photos and clears a pending delete', async () => {
    const keyIn = '8'.repeat(40);
    const keyOut = '9'.repeat(40);
    const inAlbum = await asset(folderInAlbum, 'Tadika Contoh/g.jpg', keyIn, { until: null });
    const outside = await asset(folderOutside, 'Lain/h.jpg', keyOut, { until: null });
    await writeJpeg(path.join(sourceRoot, 'Tadika Contoh/g.jpg'), 40, 30);
    await writeJpeg(path.join(sourceRoot, 'Lain/h.jpg'), 40, 30);
    const expectedOrig = originalKey(SALT, keyIn, 'Tadika Contoh/g.jpg');
    await pool.query('INSERT INTO r2_delete (key) VALUES ($1)', [expectedOrig]);

    const originals: OriginalUpload[] = [];
    const uploader: R2Uploader = {
      upload: async () => [],
      uploadOriginal: async (original) => {
        originals.push(original);
      },
    };
    for (const id of [inAlbum, outside]) {
      await processR2Job({ pool, uploader, dataDir, sourceRoot, assetId: id, r2KeySalt: SALT });
    }
    expect(originals).toHaveLength(1);
    expect(originals[0]).toMatchObject({ key: expectedOrig, mime: 'image/jpeg', filename: 'g.jpg' });
    const sourceBytes = await readFile(path.join(sourceRoot, 'Tadika Contoh/g.jpg'));
    expect(originals[0]?.body.equals(sourceBytes)).toBe(true);
    const meta = await pool.query<{ size: string; crc: string }>(
      'SELECT orig_size::text AS size, orig_crc32::text AS crc FROM asset WHERE id = $1',
      [inAlbum],
    );
    expect(meta.rows[0]).toEqual({ size: String(sourceBytes.byteLength), crc: String(crc32(sourceBytes)) });
    expect(await outbox()).toEqual([]);
    expect((await r2State(inAlbum)).r2_orig_key).toBe(expectedOrig);
    const out = await r2State(outside);
    expect(out.r2_ok).toBe(true);
    expect(out.r2_orig_key).toBeNull();

    // Without a salt, originals stay on the NAS.
    originals.length = 0;
    await processR2Job({ pool, uploader, dataDir, sourceRoot, assetId: inAlbum });
    expect(originals).toEqual([]);
    expect((await r2State(inAlbum)).r2_orig_key).toBeNull();
  });

  it('re-pushes a cached photo whose original has no size/CRC yet (pushed before 013)', async () => {
    const withCrc = await asset(folderInAlbum, 'Tadika Contoh/k1.jpg', 'b1'.repeat(20), { until: '2999-01-01', orig: 'o/k1.jpg' });
    const noCrc = await asset(folderInAlbum, 'Tadika Contoh/k2.jpg', 'b2'.repeat(20), { until: '2999-01-01', orig: 'o/k2.jpg' });
    await pool.query('UPDATE asset SET orig_size = 10, orig_crc32 = 1 WHERE id = $1', [withCrc]);
    const queued: string[] = [];
    const deps = {
      pool,
      auth: { pool, trustProxy: true },
      thumbBase: '/s/t',
      timezone: 'UTC',
      cdnBase: CDN,
      r2Originals: true,
      enqueueR2Pushes: async (assetIds: string[]) => {
        queued.push(...assetIds);
        return assetIds.length;
      },
    };
    expect(await requestR2Pushes(deps, [withCrc, noCrc])).toBe(1);
    expect(queued).toEqual([noCrc]);
  });

  it('lists only album folders with cached or recent photos for the watcher', async () => {
    await asset(folderInAlbum, 'Tadika Contoh/hot.jpg', 'a1'.repeat(20), { until: '2999-01-01' });
    await asset(folderOutside, 'Lain/hot.jpg', 'a2'.repeat(20), { until: '2999-01-01' });
    expect(await hotAlbumFolders(pool, sourceRoot)).toEqual([path.join(sourceRoot, 'Tadika Contoh')]);
    await pool.query("UPDATE asset SET r2_until = NULL, taken_at = now() - interval '400 days', mtime = now() - interval '400 days'");
    expect(await hotAlbumFolders(pool, sourceRoot)).toEqual([]);
  });

  it('S3: uploads an original with attachment headers and deletes keys (missing ok)', async () => {
    const r2 = loadR2Config();
    if (!r2) {
      console.warn('r2: skipped (R2_* env not set; CI runs an S3 mock)');
      return;
    }
    await ensureBucket(r2);
    const uploader = createS3Uploader(r2);
    const key = '0'.repeat(40);
    const directory = derivativeDirectory(dataDir, key);
    await mkdir(directory, { recursive: true });
    await writeWebp(path.join(directory, '300.webp'), 30, 20);
    await writeWebp(path.join(directory, '1600.webp'), 160, 100);
    const file = path.join(sourceRoot, 'orig.jpg');
    await writeJpeg(file, 64, 48);
    await uploader.uploadOriginal?.({
      body: await readFile(file),
      key: 'o/test-orig.jpg',
      mime: 'image/jpeg',
      filename: 'DSC é.jpg',
    });

    const client = s3Client(r2);
    const head = await client.send(new HeadObjectCommand({ Bucket: r2.bucket, Key: 'o/test-orig.jpg' }));
    expect(head.ContentType).toBe('image/jpeg');
    expect(head.ContentDisposition).toBe(attachmentDisposition('DSC é.jpg'));

    await client.send(new PutObjectCommand({ Bucket: r2.bucket, Key: 'o/other.jpg', Body: 'x' }));
    const result = await uploader.deleteKeys?.(['o/test-orig.jpg', 'o/other.jpg', 'o/never-existed.jpg']);
    expect(result).toEqual({ failed: [] });
    await expect(client.send(new HeadObjectCommand({ Bucket: r2.bucket, Key: 'o/test-orig.jpg' }))).rejects.toThrow();
  });
});

function s3Client(r2: R2Config): S3Client {
  return new S3Client({
    endpoint: r2.endpoint,
    region: r2.region,
    forcePathStyle: true,
    credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey },
  });
}

async function ensureBucket(r2: R2Config): Promise<void> {
  const client = s3Client(r2);
  try {
    await client.send(new HeadBucketCommand({ Bucket: r2.bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: r2.bucket }));
  }
}
