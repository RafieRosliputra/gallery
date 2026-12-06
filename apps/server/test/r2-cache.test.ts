import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { buildApp } from '../src/app.ts';
import { toAssetItem } from '../src/api/rows.ts';
import { cdnUrl, r2Key } from '../src/api/urls.ts';
import { loadConfig, parseCdnBase } from '../src/config.ts';
import { r2TtlSql } from '../src/jobs/recency.ts';
import { buildAlbumManifest, syncManifests, syncWebShell } from '../src/offline/manifest.ts';
import type { R2Uploader } from '../src/r2/uploader.ts';
import { createPool, resetAndMigrate } from './helpers/db.ts';

const CDN = 'https://cdn.example.com';
const KEY_LIVE = '1'.repeat(40);
const KEY_EXPIRED = '2'.repeat(40);
const KEY_NEVER = '3'.repeat(40);

describe('CDN URLs (pure)', () => {
  const row = {
    id: '1',
    deriv_key: KEY_LIVE,
    w: 3,
    h: 2,
    taken_at: null,
    camera: null,
    thumbhash: null,
    mime: 'image/jpeg',
  };

  it('uses the CDN only when the R2 copy is live and CDN_BASE is set', () => {
    expect(toAssetItem({ ...row, r2_live: true }, '/s/t', undefined, CDN)).toMatchObject({
      thumb: `${CDN}/t/${KEY_LIVE}/300.webp`,
      preview: `${CDN}/t/${KEY_LIVE}/1600.webp`,
    });
    expect(toAssetItem({ ...row, r2_live: false }, '/s/t', undefined, CDN).thumb).toBe(`/s/t/${KEY_LIVE}/300.webp`);
    expect(toAssetItem({ ...row, r2_live: null }, '/s/t', undefined, CDN).thumb).toBe(`/s/t/${KEY_LIVE}/300.webp`);
    expect(toAssetItem({ ...row, r2_live: true }, '/s/t').thumb).toBe(`/s/t/${KEY_LIVE}/300.webp`);
  });

  it('CDN path equals the R2 object key', () => {
    expect(cdnUrl(CDN, KEY_LIVE, '300')).toBe(`${CDN}/${r2Key(KEY_LIVE, '300')}`);
  });

  it('parses CDN_BASE', () => {
    expect(parseCdnBase(undefined)).toBeUndefined();
    expect(parseCdnBase('  ')).toBeUndefined();
    expect(parseCdnBase('https://cdn.example.com/')).toBe(CDN);
    expect(parseCdnBase('http://localhost:9000/bucket')).toBe('http://localhost:9000/bucket');
    expect(() => parseCdnBase('/s/t')).toThrow(/CDN_BASE/);
    expect(() => parseCdnBase('ftp://cdn.example.com')).toThrow(/CDN_BASE/);
    expect(() => parseCdnBase('https://cdn.example.com/?x=1')).toThrow(/CDN_BASE/);
    expect(loadConfig({ DATABASE_URL: 'postgres://x/y_test', CDN_BASE: `${CDN}/` }).cdnBase).toBe(CDN);
    expect(loadConfig({ DATABASE_URL: 'postgres://x/y_test' }).cdnBase).toBeUndefined();
  });
});

describe('R2 edge cache (pg)', () => {
  let pool: Pool;
  let app: FastifyInstance;
  let dataDir: string;
  const pushed: string[][] = [];
  const ids: Record<'live' | 'expired' | 'never', string> = { live: '', expired: '', never: '' };

  beforeAll(async () => {
    await resetAndMigrate();
    pool = createPool(4);
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'r2-cache-'));

    const root = await pool.query<{ id: string }>("INSERT INTO folder (path) VALUES ('.') RETURNING id");
    const folder = await pool.query<{ id: string }>(
      "INSERT INTO folder (path, parent_id) VALUES ('Klien Demo', $1) RETURNING id",
      [root.rows[0]?.id],
    );
    const folderId = folder.rows[0]?.id ?? '';
    const client = await pool.query<{ id: string }>(
      "INSERT INTO client (name, slug) VALUES ('Klien Demo', 'klien-demo') RETURNING id",
    );
    const album = await pool.query<{ id: string }>(
      `INSERT INTO album (client_id, title, slug, allow_download) VALUES ($1, 'Tadika Contoh', 'tadika-contoh', true)
       RETURNING id`,
      [client.rows[0]?.id],
    );
    await pool.query('INSERT INTO album_folder (album_id, folder_id, recursive) VALUES ($1, $2, true)', [
      album.rows[0]?.id,
      folderId,
    ]);

    const insert = async (name: string, key: string, r2Until: string | null, takenAt: string): Promise<string> => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO asset (path, folder_id, size, mtime, deriv_key, taken_at, w, h, mime, thumb_ok, r2_ok, r2_until)
         VALUES ($1, $2, 100, now(), $3, $4, 3, 2, 'image/jpeg', true, $5, $6) RETURNING id::text AS id`,
        [`Klien Demo/${name}`, folderId, key, takenAt, r2Until !== null, r2Until],
      );
      return rows[0]?.id ?? '';
    };
    ids.live = await insert('live.jpg', KEY_LIVE, '2999-01-01T00:00:00Z', '2026-12-01T10:00:00Z');
    ids.expired = await insert('expired.jpg', KEY_EXPIRED, '2000-01-01T00:00:00Z', '2026-12-01T09:00:00Z');
    ids.never = await insert('never.jpg', KEY_NEVER, null, '2026-12-01T08:00:00Z');

    app = buildApp({
      pool,
      version: 'test',
      dataDir,
      thumbBase: '/s/t',
      cdnBase: `${CDN}/`,
      timezone: 'UTC',
      r2Enabled: true,
      enqueueR2Pushes: async (assetIds) => {
        pushed.push([...assetIds].sort());
        return assetIds.length;
      },
    });
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function bucketAssets(): Promise<{ id: string; thumb: string; preview: string }[]> {
    const album = await app.inject({ method: 'GET', url: '/s/api/album/tadika-contoh' });
    expect(album.statusCode).toBe(200);
    const key = album.json().buckets[0]?.key as string;
    const page = await app.inject({ method: 'GET', url: `/s/api/bucket/${key}?album=tadika-contoh` });
    expect(page.statusCode).toBe(200);
    return page.json().assets;
  }

  it('hands out CDN URLs for live copies and origin URLs otherwise', async () => {
    const assets = await bucketAssets();
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    expect(byId.get(ids.live)).toMatchObject({
      thumb: `${CDN}/t/${KEY_LIVE}/300.webp`,
      preview: `${CDN}/t/${KEY_LIVE}/1600.webp`,
    });
    expect(byId.get(ids.expired)?.thumb).toBe(`/s/t/${KEY_EXPIRED}/300.webp`);
    expect(byId.get(ids.never)?.thumb).toBe(`/s/t/${KEY_NEVER}/300.webp`);

    const client = await app.inject({ method: 'GET', url: '/s/api/client/klien-demo' });
    expect(client.json().albums[0].cover.thumb).toBe(`${CDN}/t/${KEY_LIVE}/300.webp`);

    const lookup = await app.inject({ method: 'GET', url: `/s/api/asset/${ids.expired}?album=tadika-contoh` });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().asset.thumb).toBe(`/s/t/${KEY_EXPIRED}/300.webp`);
    const liveLookup = await app.inject({ method: 'GET', url: `/s/api/asset/${ids.live}?album=tadika-contoh` });
    expect(liveLookup.json().asset.preview).toBe(`${CDN}/t/${KEY_LIVE}/1600.webp`);
  });

  it('queues a re-push once for photos shown without a live copy', async () => {
    pushed.length = 0;
    await pool.query('UPDATE asset SET r2_queued_at = NULL');
    await bucketAssets();
    expect(pushed).toEqual([[ids.expired, ids.never].sort()]);

    await bucketAssets();
    expect(pushed).toHaveLength(1);
  });

  it('builds an album manifest from the real API, with a ZIP list of cached originals', async () => {
    const empty = await buildAlbumManifest(app, pool, 'tadika-contoh');
    expect(empty?.resolve).toMatchObject({ kind: 'album' });
    expect(empty?.album.total).toBe(3);
    const monthKey = empty?.album.buckets[0]?.key ?? '';
    expect(empty?.buckets[monthKey]).toHaveLength(3);
    expect(empty?.buckets[monthKey]?.find((asset) => asset.id === ids.live)?.thumb).toBe(`${CDN}/t/${KEY_LIVE}/300.webp`);
    expect(empty?.folders['']).toBeDefined();
    expect(empty?.zip).toEqual({ allowDownload: true, files: [], missing: 3 });

    await pool.query(
      `UPDATE asset SET r2_orig_key = 'o/' || repeat('a', 40) || '.jpg', orig_size = 1234, orig_crc32 = 4294967295
       WHERE id = $1`,
      [ids.live],
    );
    const withOriginal = await buildAlbumManifest(app, pool, 'tadika-contoh');
    expect(withOriginal?.zip.missing).toBe(2);
    expect(withOriginal?.zip.files).toEqual([
      expect.objectContaining({ id: ids.live, key: `o/${'a'.repeat(40)}.jpg`, size: 1234, crc32: 4294967295, name: 'live.jpg' }),
    ]);
  });

  it('pushes changed manifests and the web shell once, removes manifests of deleted slugs', async () => {
    const put: { key: string; type: string; cache: string }[] = [];
    const deleted: string[][] = [];
    const uploader: R2Uploader = {
      upload: async () => [],
      putObject: async (key, _body, type, cache) => {
        put.push({ key, type, cache });
      },
      deleteKeys: async (keys) => {
        deleted.push(keys);
        return { failed: [] };
      },
    };
    const webDir = path.join(dataDir, 'web');
    await mkdir(path.join(webDir, '_app/immutable'), { recursive: true });
    await writeFile(
      path.join(webDir, 'index.html'),
      '<html><head><meta http-equiv="content-security-policy" content="default-src \'self\'"></head></html>',
    );
    await writeFile(path.join(webDir, '_app/immutable/app.js'), 'console.log(1)');
    const options = { app, pool, uploader, webDir };

    expect(await syncWebShell(options)).toBe(true);
    expect(put.map((entry) => entry.key.replace(/[a-f0-9]{16}/, 'H'))).toEqual([
      'w/H/_app/immutable/app.js',
      'w/H/index.html',
      'w/current.json',
    ]);
    expect(put[0]?.cache).toBe('public, max-age=31536000, immutable');
    expect(await syncWebShell(options)).toBe(false);

    put.length = 0;
    expect(await syncManifests(options)).toEqual({ pushed: 2, removed: 0 });
    expect(put.map((entry) => entry.key).sort()).toEqual(['m/klien-demo.json', 'm/tadika-contoh.json']);
    expect(put.every((entry) => entry.type === 'application/json' && entry.cache === 'no-store')).toBe(true);
    expect(await syncManifests(options)).toEqual({ pushed: 0, removed: 0 });

    await pool.query("INSERT INTO r2_offline (key, hash) VALUES ('m/old-album.json', 'x')");
    expect(await syncManifests(options)).toEqual({ pushed: 0, removed: 1 });
    expect(deleted).toEqual([['m/old-album.json']]);
  });

  it('gives a recent photo 60 days and an old one 30 days', async () => {
    await pool.query("UPDATE asset SET taken_at = now() - interval '5 days', mtime = now() - interval '5 days' WHERE id = $1", [
      ids.never,
    ]);
    await pool.query("UPDATE asset SET taken_at = now() - interval '400 days', mtime = now() - interval '400 days' WHERE id = $1", [
      ids.expired,
    ]);
    await pool.query(`UPDATE asset SET r2_until = now() + ${r2TtlSql()} WHERE id = ANY($1::bigint[])`, [
      [ids.never, ids.expired],
    ]);
    const { rows } = await pool.query<{ id: string; days: number }>(
      `SELECT id::text AS id, round(extract(epoch FROM r2_until - now()) / 86400)::int AS days
       FROM asset WHERE id = ANY($1::bigint[])`,
      [[ids.never, ids.expired]],
    );
    const days = new Map(rows.map((row) => [row.id, row.days]));
    expect(days.get(ids.never)).toBe(60);
    expect(days.get(ids.expired)).toBe(30);
  });
});
