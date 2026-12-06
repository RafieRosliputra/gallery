import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type {
  AlbumFolderResponse,
  AlbumResponse,
  AssetItem,
  BucketResponse,
  ClientResponse,
  ResolveResponse,
} from '@gallery/shared';
import { albumFolderIds, findAlbumBySlug } from '../api/repository.js';
import { zipEntryName } from '../api/zip.js';
import type { R2Uploader } from '../r2/uploader.js';

/**
 * Offline copy of the public gallery in R2 (docs/PLAN-r2-cache.md § 3.6).
 * Every album and client gets `m/<slug>.json`, built from the real API
 * responses (app.inject), so the Worker can answer the same requests while the
 * NAS is off. The SPA shell goes to `w/<hash>/…` with `w/current.json`.
 */

export const MANIFEST_VERSION = 1;
const PAGE_LIMIT = 500;
/** Albums larger than this are not copied (the manifest would be too big to parse per request). */
const MAX_MANIFEST_ASSETS = 20_000;
/** An original must stay cached at least this long to be listed for a ZIP. */
const ZIP_MARGIN_SQL = "interval '1 hour'";

export interface ZipFileEntry {
  id: string;
  key: string;
  size: number;
  crc32: number;
  name: string;
  camera: string | null;
  takenAt: string | null;
}

export interface AlbumManifest {
  v: number;
  kind: 'album';
  slug: string;
  builtAt: string;
  resolve: ResolveResponse;
  album: AlbumResponse;
  /** Bucket key (month `YYYY-MM` or folder `f:<id>`) → every asset, in API order. */
  buckets: Record<string, AssetItem[]>;
  /** `''` = album top, else the folder id → folder view. */
  folders: Record<string, AlbumFolderResponse>;
  zip: { allowDownload: boolean; files: ZipFileEntry[]; missing: number };
}

export interface ClientManifest {
  v: number;
  kind: 'client';
  slug: string;
  builtAt: string;
  resolve: ResolveResponse;
  client: ClientResponse;
}

export type Manifest = AlbumManifest | ClientManifest;

type Get = <T>(url: string) => Promise<T | null>;

function injector(app: FastifyInstance, originSecret?: string): Get {
  return async <T>(url: string): Promise<T | null> => {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { host: 'johorstudio.com', ...(originSecret ? { 'x-origin-secret': originSecret } : {}) },
    });
    if (response.statusCode !== 200) return null;
    return response.json() as T;
  };
}

async function allPages(get: Get, key: string, slug: string): Promise<AssetItem[]> {
  const assets: AssetItem[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ album: slug, limit: String(PAGE_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    const page: BucketResponse | null = await get<BucketResponse>(`/s/api/bucket/${encodeURIComponent(key)}?${params}`);
    if (!page) break;
    assets.push(...page.assets);
    cursor = page.nextCursor;
  } while (cursor && assets.length < MAX_MANIFEST_ASSETS);
  return assets;
}

export async function buildAlbumManifest(
  app: FastifyInstance,
  pool: Pool,
  slug: string,
  originSecret?: string,
): Promise<AlbumManifest | null> {
  const get = injector(app, originSecret);
  const resolve = await get<ResolveResponse>(`/s/api/resolve/${encodeURIComponent(slug)}`);
  const album = await get<AlbumResponse>(`/s/api/album/${encodeURIComponent(slug)}`);
  if (!resolve || !album || album.total > MAX_MANIFEST_ASSETS) return null;

  const buckets: Record<string, AssetItem[]> = {};
  for (const bucket of album.buckets) buckets[bucket.key] = await allPages(get, bucket.key, slug);

  const folders: Record<string, AlbumFolderResponse> = {};
  const queue: string[] = [''];
  while (queue.length > 0 && Object.keys(folders).length < 2_000) {
    const folderId = queue.shift() ?? '';
    if (folderId in folders) continue;
    const view = await get<AlbumFolderResponse>(
      `/s/api/album/${encodeURIComponent(slug)}/folders${folderId ? `?folder=${encodeURIComponent(folderId)}` : ''}`,
    );
    if (!view) continue;
    folders[folderId] = view;
    for (const card of view.folders) queue.push(card.id);
    const key = view.folderId ? `f:${view.folderId}` : null;
    if (key && view.assetCount > 0 && !(key in buckets)) buckets[key] = await allPages(get, key, slug);
  }

  const record = await findAlbumBySlug(pool, slug);
  const zip: AlbumManifest['zip'] = { allowDownload: Boolean(record?.allowDownload), files: [], missing: 0 };
  if (record?.allowDownload) {
    const folderIds = await albumFolderIds(pool, record.id);
    const { rows } = await pool.query<{
      id: string;
      key: string | null;
      size: string | null;
      crc: string | null;
      path: string;
      mime: string;
      camera: string | null;
      taken_at: Date | null;
      live: boolean;
    }>(
      `SELECT id::text AS id, r2_orig_key AS key, orig_size::text AS size, orig_crc32::text AS crc,
              path, mime, camera, taken_at,
              (r2_until IS NOT NULL AND r2_until > now() + ${ZIP_MARGIN_SQL}) AS live
       FROM asset
       WHERE deleted_at IS NULL AND folder_id = ANY($1::bigint[])
       ORDER BY taken_at DESC NULLS LAST, id DESC`,
      [folderIds],
    );
    const used = new Set<string>();
    for (const row of rows) {
      if (!row.live || !row.key || row.size === null || row.crc === null) {
        zip.missing += 1;
        continue;
      }
      zip.files.push({
        id: row.id,
        key: row.key,
        size: Number(row.size),
        crc32: Number(row.crc),
        name: zipEntryName(row.path, row.mime, used),
        camera: row.camera,
        takenAt: row.taken_at ? row.taken_at.toISOString() : null,
      });
    }
  }

  return {
    v: MANIFEST_VERSION,
    kind: 'album',
    slug,
    builtAt: new Date().toISOString(),
    resolve,
    album,
    buckets,
    folders,
    zip,
  };
}

export async function buildClientManifest(
  app: FastifyInstance,
  slug: string,
  originSecret?: string,
): Promise<ClientManifest | null> {
  const get = injector(app, originSecret);
  const resolve = await get<ResolveResponse>(`/s/api/resolve/${encodeURIComponent(slug)}`);
  const client = await get<ClientResponse>(`/s/api/client/${encodeURIComponent(slug)}`);
  if (!resolve || !client) return null;
  return { v: MANIFEST_VERSION, kind: 'client', slug, builtAt: new Date().toISOString(), resolve, client };
}

/** Content hash without the build time, so an unchanged album is not pushed again. */
export function manifestHash(manifest: Manifest): string {
  const { builtAt: _builtAt, ...rest } = manifest;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

export function manifestKey(slug: string): string {
  return `m/${slug}.json`;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export function webContentType(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

async function listFiles(root: string, relative = ''): Promise<string[]> {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(root, child)));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

export interface OfflineSyncOptions {
  app: FastifyInstance;
  pool: Pool;
  uploader: R2Uploader;
  webDir: string;
  originSecret?: string;
  logger?: { info: (message: string) => void; error: (message: string) => void };
}

/** The SPA shell under `w/<hash>/`, then `w/current.json` pointing at it. Skipped when unchanged. */
export async function syncWebShell(options: OfflineSyncOptions): Promise<boolean> {
  const putObject = options.uploader.putObject;
  if (!putObject) return false;
  const indexFile = path.join(options.webDir, 'index.html');
  let index: Buffer;
  try {
    index = await readFile(indexFile);
  } catch {
    return false;
  }
  const files = (await listFiles(options.webDir)).sort();
  const hasher = createHash('sha256');
  for (const file of files) hasher.update(file).update('\0').update(await readFile(path.join(options.webDir, file)));
  const hash = hasher.digest('hex').slice(0, 16);
  const { rows } = await options.pool.query<{ hash: string }>("SELECT hash FROM r2_offline WHERE key = 'w/current.json'");
  if (rows[0]?.hash === hash) return false;

  for (const file of files) {
    if (file.split('/').some((part) => part === '..' || part === '')) continue;
    const cache = file.startsWith('_app/immutable/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
    await putObject(`w/${hash}/${file}`, await readFile(path.join(options.webDir, file)), webContentType(file), cache);
  }
  const csp = /<meta http-equiv="content-security-policy" content="([^"]+)">/i.exec(index.toString('utf8'))?.[1] ?? null;
  await putObject(
    'w/current.json',
    Buffer.from(JSON.stringify({ prefix: `w/${hash}/`, csp })),
    'application/json',
    'no-store',
  );
  await options.pool.query(
    `INSERT INTO r2_offline (key, hash) VALUES ('w/current.json', $1)
     ON CONFLICT (key) DO UPDATE SET hash = EXCLUDED.hash, pushed_at = now()`,
    [hash],
  );
  options.logger?.info(`offline: web shell ${hash} pushed (${files.length} files)`);
  return true;
}

/** Pushes changed album/client manifests and removes ones whose slug is gone. */
export async function syncManifests(options: OfflineSyncOptions): Promise<{ pushed: number; removed: number }> {
  const putObject = options.uploader.putObject;
  const result = { pushed: 0, removed: 0 };
  if (!putObject) return result;

  const { rows: slugs } = await options.pool.query<{ slug: string; kind: 'client' | 'album' }>(
    'SELECT slug, kind FROM slug_registry ORDER BY slug',
  );
  const { rows: known } = await options.pool.query<{ key: string; hash: string }>(
    "SELECT key, hash FROM r2_offline WHERE key LIKE 'm/%'",
  );
  const pushedHash = new Map(known.map((row) => [row.key, row.hash]));

  for (const { slug, kind } of slugs) {
    try {
      const manifest =
        kind === 'album'
          ? await buildAlbumManifest(options.app, options.pool, slug, options.originSecret)
          : await buildClientManifest(options.app, slug, options.originSecret);
      if (!manifest) continue;
      const key = manifestKey(slug);
      const hash = manifestHash(manifest);
      if (pushedHash.get(key) === hash) continue;
      await putObject(key, Buffer.from(JSON.stringify(manifest)), 'application/json', 'no-store');
      await options.pool.query(
        `INSERT INTO r2_offline (key, hash) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET hash = EXCLUDED.hash, pushed_at = now()`,
        [key, hash],
      );
      result.pushed += 1;
    } catch (error) {
      options.logger?.error(`offline: manifest ${slug}: ${(error as Error).message}`);
    }
  }

  const live = new Set(slugs.map((row) => manifestKey(row.slug)));
  const stale = known.map((row) => row.key).filter((key) => !live.has(key));
  if (stale.length > 0 && options.uploader.deleteKeys) {
    const { failed } = await options.uploader.deleteKeys(stale);
    const failedKeys = new Set(failed.map((entry) => entry.key));
    const removed = stale.filter((key) => !failedKeys.has(key));
    if (removed.length > 0) await options.pool.query('DELETE FROM r2_offline WHERE key = ANY($1::text[])', [removed]);
    result.removed = removed.length;
  }
  return result;
}

/** Web shell once, then manifests every `intervalMs` (default 2 min). Returns stop(). */
export function startOfflineSync(options: OfflineSyncOptions & { intervalMs?: number }): () => void {
  let running = false;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      await syncWebShell(options).catch((error: unknown) =>
        options.logger?.error(`offline: web shell: ${(error as Error).message}`),
      );
      const { pushed, removed } = await syncManifests(options);
      if (pushed + removed > 0) options.logger?.info(`offline: manifests pushed=${pushed} removed=${removed}`);
    } catch (error) {
      options.logger?.error(`offline: sync failed: ${(error as Error).message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? 120_000);
  timer.unref();
  const first = setTimeout(() => void tick(), 15_000);
  first.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(first);
  };
}
