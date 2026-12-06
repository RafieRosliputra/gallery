// Offline mode: when the NAS (origin) cannot be reached, answer the public
// gallery from the copy the NAS keeps in R2 (docs/PLAN-r2-cache.md § 3.6):
//   m/<slug>.json   album/client manifest (real API responses + ZIP file list)
//   w/current.json  { prefix, csp } of the SPA shell under w/<hash>/
// and build album ZIPs straight from the originals in R2.
import { writeZip, zipLength, type ZipEntry } from './zip';

export interface OfflineEnv {
  GALLERY: R2Bucket;
}

interface AssetItem {
  id: string;
  camera: string | null;
  [key: string]: unknown;
}

interface BucketSummary {
  key: string;
  count: number;
  [key: string]: unknown;
}

interface ZipFileEntry {
  id: string;
  key: string;
  size: number;
  crc32: number;
  name: string;
  camera: string | null;
  takenAt: string | null;
}

interface AlbumManifest {
  v: number;
  kind: 'album';
  slug: string;
  resolve: unknown;
  album: { buckets: BucketSummary[]; total: number; [key: string]: unknown };
  buckets: Record<string, AssetItem[]>;
  folders: Record<string, unknown>;
  zip: { allowDownload: boolean; files: ZipFileEntry[]; missing: number };
}

interface ClientManifest {
  v: number;
  kind: 'client';
  slug: string;
  resolve: unknown;
  client: unknown;
}

type Manifest = AlbumManifest | ClientManifest;

const SLUG = /^[a-z0-9-]{3,60}$/;
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const OFFLINE_MESSAGE = 'Galeri dalam mod luar talian: sebahagian fungsi tidak tersedia buat masa ini.';
const HEAD_BATCH = 50;

export async function readManifest(env: OfflineEnv, slug: string | null): Promise<Manifest | null> {
  if (!slug || !SLUG.test(slug)) return null;
  try {
    const object = await env.GALLERY.get(`m/${slug}.json`);
    if (!object) return null;
    const manifest = (await object.json()) as Manifest;
    return manifest && manifest.v === 1 ? manifest : null;
  } catch {
    return null;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-gallery-offline': '1',
    },
  });
}

function notFound(): Response {
  return json({ error: 'not_found', message: 'Not found.' }, 404);
}

function unavailable(): Response {
  return json({ error: 'offline', message: OFFLINE_MESSAGE }, 503);
}

function sameCamera(asset: { camera: string | null }, camera: string | null): boolean {
  return camera === null || (asset.camera ?? '').toLowerCase() === camera.toLowerCase();
}

function cameraParam(url: URL): string | null {
  const cam = url.searchParams.get('cam')?.trim() ?? '';
  return cam === '' || cam.toLowerCase() === 'all' ? null : cam;
}

/** Public API answered from the manifest; null = no answer (caller sends 503). */
export async function offlineApi(env: OfflineEnv, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  // ['s', 'api', route, ...]
  const route = parts[2];
  const id = parts[3] ?? null;

  if (route === 'health') return json({ ok: false, version: 'offline', db: 'down' }, 503);

  if (route === 'resolve') {
    const manifest = await readManifest(env, id);
    return manifest ? json(manifest.resolve) : notFound();
  }

  if (route === 'client') {
    const manifest = await readManifest(env, id);
    return manifest?.kind === 'client' ? json(manifest.client) : notFound();
  }

  if (route === 'album') {
    const manifest = await readManifest(env, id);
    if (manifest?.kind !== 'album') return notFound();
    if (parts[4] === 'folders') {
      const view = manifest.folders[url.searchParams.get('folder') ?? ''];
      return view ? json(view) : unavailable();
    }
    if (parts.length > 4) return unavailable();
    const camera = cameraParam(url);
    if (!camera) return json(manifest.album);
    const buckets = manifest.album.buckets
      .filter((bucket) => MONTH_KEY.test(bucket.key))
      .map((bucket) => ({
        ...bucket,
        count: (manifest.buckets[bucket.key] ?? []).filter((asset) => sameCamera(asset, camera)).length,
      }))
      .filter((bucket) => bucket.count > 0);
    return json({ ...manifest.album, buckets, total: buckets.reduce((sum, bucket) => sum + bucket.count, 0) });
  }

  if (route === 'bucket' && id) {
    const manifest = await readManifest(env, url.searchParams.get('album'));
    if (manifest?.kind !== 'album') return unavailable();
    const all = manifest.buckets[id];
    if (!all) return unavailable();
    const camera = cameraParam(url);
    const list = camera ? all.filter((asset) => sameCamera(asset, camera)) : all;
    const cursor = /^off:(\d{1,7})$/.exec(url.searchParams.get('cursor') ?? '');
    const offset = cursor ? Number(cursor[1]) : 0;
    const requested = Number(url.searchParams.get('limit') ?? '100');
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 500) : 100;
    const assets = list.slice(offset, offset + limit);
    const next = offset + limit < list.length ? `off:${offset + limit}` : null;
    return json({ assets, nextCursor: next });
  }

  if (route === 'asset' && id) {
    const manifest = await readManifest(env, url.searchParams.get('album'));
    if (manifest?.kind !== 'album') return unavailable();
    for (const list of Object.values(manifest.buckets)) {
      const asset = list.find((item) => item.id === id);
      if (asset) return json({ asset, albumSlug: manifest.slug });
    }
    return notFound();
  }

  return unavailable();
}

/** The SPA shell from R2 (index.html for every page, real files for assets). */
export async function offlineShell(env: OfflineEnv, url: URL): Promise<Response | null> {
  let current: { prefix: string; csp: string | null } | null = null;
  try {
    const object = await env.GALLERY.get('w/current.json');
    current = object ? ((await object.json()) as { prefix: string; csp: string | null }) : null;
  } catch {
    current = null;
  }
  if (!current || !/^w\/[a-f0-9]{16}\/$/.test(current.prefix)) return null;

  const relative = decodeURIComponent(url.pathname.replace(/^\/s\/?/, ''));
  const isFile = relative !== '' && /\.[A-Za-z0-9]{1,12}$/.test(relative) && !relative.split('/').includes('..');
  if (isFile) {
    const object = await env.GALLERY.get(current.prefix + relative);
    if (object) {
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set('ETag', object.httpEtag);
      headers.set('X-Content-Type-Options', 'nosniff');
      return new Response(object.body, { headers });
    }
    if (relative.startsWith('_app/')) return new Response('Not found.', { status: 404 });
  }

  const index = await env.GALLERY.get(`${current.prefix}index.html`);
  if (!index) return null;
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'x-gallery-offline': '1',
  });
  if (current.csp) headers.set('content-security-policy', current.csp);
  return new Response(index.body, { headers });
}

interface ZipRequest {
  albumSlug: string;
  ids: string[] | null;
  camera: string | null;
}

export function parseZipBody(text: string): ZipRequest | null {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const albumSlug = typeof body.albumSlug === 'string' ? body.albumSlug.trim() : '';
    if (!SLUG.test(albumSlug)) return null;
    const cam = typeof body.cam === 'string' ? body.cam.trim() : '';
    const ids = Array.isArray(body.ids) ? body.ids.map((value) => String(value)) : null;
    if (ids && ids.some((value) => !/^\d{1,19}$/.test(value))) return null;
    return { albumSlug, ids, camera: cam === '' || cam.toLowerCase() === 'all' ? null : cam };
  } catch {
    return null;
  }
}

/**
 * ZIP from R2 when every requested original is cached there and unchanged;
 * null = cannot (caller tries the NAS). Checks each object first, so the
 * declared Content-Length is exact.
 */
export async function r2Zip(
  env: OfflineEnv,
  request: ZipRequest,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response | null> {
  const manifest = await readManifest(env, request.albumSlug);
  if (manifest?.kind !== 'album') return null;
  if (!manifest.zip.allowDownload) {
    return json({ error: 'download_disabled', message: 'Downloads are turned off for this album.' }, 403);
  }

  let files = manifest.zip.files;
  if (request.ids) {
    const byId = new Map(files.map((file) => [file.id, file]));
    const picked: ZipFileEntry[] = [];
    for (const id of request.ids) {
      const file = byId.get(id);
      if (!file) return null; // not cached: the NAS has to build this one
      picked.push(file);
    }
    files = picked;
  } else {
    if (manifest.zip.missing > 0) return null;
    files = files.filter((file) => sameCamera(file, request.camera));
  }
  if (files.length === 0) return null;

  for (let offset = 0; offset < files.length; offset += HEAD_BATCH) {
    const batch = files.slice(offset, offset + HEAD_BATCH);
    const heads = await Promise.all(batch.map((file) => env.GALLERY.head(file.key)));
    if (heads.some((head, index) => !head || head.size !== batch[index]?.size)) return null;
  }

  const entries: ZipEntry[] = files.map((file) => ({
    name: file.name,
    size: file.size,
    crc32: file.crc32,
    date: file.takenAt ? new Date(file.takenAt) : null,
  }));
  // FixedLengthStream makes the runtime send the exact Content-Length (download progress).
  const { readable, writable } = new FixedLengthStream(zipLength(entries));
  const done = writeZip(
    entries,
    async (index) => {
      const file = files[index];
      const object = file ? await env.GALLERY.get(file.key) : null;
      return object ? (object.body as ReadableStream<Uint8Array>) : null;
    },
    writable,
  ).catch(() => undefined);
  if (waitUntil) waitUntil(done);

  return new Response(readable, {
    status: 200,
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${manifest.slug}.zip"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-gallery-zip': 'r2',
    },
  });
}

export function offlineUnavailable(): Response {
  return unavailable();
}
