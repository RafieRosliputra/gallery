import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import worker from '../src/index.ts';

const KEY = 'a'.repeat(40);
const UPLOAD_SECRET = 'upload-secret-for-tests';
const ORIGIN_SECRET = 'origin-secret-for-tests';

interface OriginCall {
  url: string;
  method: string;
  secret: string;
  forwardedHost: string;
  forwardedProto: string;
  body: string;
}

let mf: Miniflare;
let originCalls: OriginCall[];
let originHandler: (request: Request) => Response | Promise<Response>;

beforeEach(async () => {
  originCalls = [];
  originHandler = () => new Response('origin', { status: 200 });

  mf = new Miniflare({
    modules: true,
    scriptPath: path.resolve('dist/index.mjs'),
    // Stable miniflare's bundled workerd predates the Worker's deploy date.
    // The handler uses no newer runtime feature, so the test date is capped here.
    compatibilityDate: '2026-08-06',
    bindings: {
      UPLOAD_SECRET,
      ORIGIN_SECRET,
    },
    r2Buckets: ['GALLERY'],
    serviceBindings: {
      ORIGIN: async (request: Request) => {
        originCalls.push({
          url: new URL(request.url).pathname + new URL(request.url).search,
          method: request.method,
          secret: request.headers.get('x-origin-secret') ?? '',
          forwardedHost: request.headers.get('x-forwarded-host') ?? '',
          forwardedProto: request.headers.get('x-forwarded-proto') ?? '',
          body: request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text(),
        });
        return originHandler(request);
      },
    },
  });
  await mf.ready;
});

afterEach(async () => {
  await mf.dispose();
});

type DispatchInit = Parameters<Miniflare['dispatchFetch']>[1];

async function dispatch(url: string, init?: DispatchInit) {
  return mf.dispatchFetch(url, init);
}

describe('worker proxy', () => {
  it('proxies app routes to ORIGIN with the secret and forwarded headers', async () => {
    originHandler = (request) =>
      new Response(JSON.stringify({ seen: new URL(request.url).pathname }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' },
      });

    const response = await dispatch('https://johorstudio.com/s/api/resolve/klien-demo?x=1', {
      headers: { 'x-origin-secret': 'client-supplied-spoof' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ seen: '/s/api/resolve/klien-demo' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(originCalls).toHaveLength(1);
    expect(originCalls[0]).toMatchObject({
      url: '/s/api/resolve/klien-demo?x=1',
      method: 'GET',
      secret: ORIGIN_SECRET,
      forwardedHost: 'johorstudio.com',
      forwardedProto: 'https',
    });
  });

  it('proxies POST bodies unchanged', async () => {
    originHandler = () => new Response('zipped', { status: 200 });
    const body = JSON.stringify({ albumSlug: 'album-a', ids: ['1', '2'] });
    const response = await dispatch('https://johorstudio.com/s/api/zip', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    expect(originCalls[0]?.method).toBe('POST');
    expect(originCalls[0]?.body).toBe(body);
  });

  it('proxies the bare /s route', async () => {
    const response = await dispatch('https://johorstudio.com/s');
    expect(response.status).toBe(200);
    expect(originCalls[0]?.url).toBe('/s');
  });

  it('passes an origin 500 through unchanged', async () => {
    originHandler = () => new Response('origin failed', { status: 500 });
    const response = await dispatch('https://johorstudio.com/s/portal');
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('origin failed');
  });
});

describe('worker thumbnails', () => {
  it('serves derivatives from R2 without touching the origin', async () => {
    const bucket = await mf.getR2Bucket('GALLERY');
    await bucket.put(`t/${KEY}/300.webp`, 'r2-grid', {
      httpMetadata: { contentType: 'image/webp' },
    });

    const response = await dispatch(`https://johorstudio.com/s/t/${KEY}/300.webp`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('r2-grid');
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(originCalls).toHaveLength(0);
  });

  it('falls back to the origin on an R2 miss', async () => {
    originHandler = () => new Response('local-fallback', { status: 200 });
    const response = await dispatch(`https://johorstudio.com/s/t/${KEY}/1600.webp`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('local-fallback');
    expect(originCalls[0]?.url).toBe(`/s/t/${KEY}/1600.webp`);
  });
});

describe('worker R2 upload', () => {
  it('rejects missing and wrong X-Upload-Secret', async () => {
    const missing = await dispatch(`https://johorstudio.com/s/_r2/t/${KEY}/300.webp`, { method: 'PUT', body: 'x' });
    expect(missing.status).toBe(403);
    const wrong = await dispatch(`https://johorstudio.com/s/_r2/t/${KEY}/300.webp`, {
      method: 'PUT',
      body: 'x',
      headers: { 'x-upload-secret': 'wrong' },
    });
    expect(wrong.status).toBe(403);
    expect(originCalls).toHaveLength(0);
  });

  it('rejects bad keys and non-PUT methods', async () => {
    const badKey = await dispatch('https://johorstudio.com/s/_r2/not-a-key', {
      method: 'PUT',
      body: 'x',
      headers: { 'x-upload-secret': UPLOAD_SECRET },
    });
    expect(badKey.status).toBe(400);

    const get = await dispatch(`https://johorstudio.com/s/_r2/t/${KEY}/300.webp`, {
      method: 'GET',
      headers: { 'x-upload-secret': UPLOAD_SECRET },
    });
    expect(get.status).toBe(405);
  });

  it('stores the derivative in R2 with immutable metadata', async () => {
    const response = await dispatch(`https://johorstudio.com/s/_r2/t/${KEY}/1600.webp`, {
      method: 'PUT',
      body: 'uploaded-bytes',
      headers: { 'x-upload-secret': UPLOAD_SECRET },
    });
    expect(response.status).toBe(201);

    const bucket = await mf.getR2Bucket('GALLERY');
    const object = await bucket.get(`t/${KEY}/1600.webp`);
    expect(await object?.text()).toBe('uploaded-bytes');
    expect(object?.httpMetadata?.contentType).toBe('image/webp');
    expect(object?.httpMetadata?.cacheControl).toBe('public, max-age=31536000, immutable');

    const served = await dispatch(`https://johorstudio.com/s/t/${KEY}/1600.webp`);
    expect(await served.text()).toBe('uploaded-bytes');
  });
});

describe('worker originals and deletes', () => {
  const ORIG = `o/${'b'.repeat(40)}.jpg`;
  const disposition = `attachment; filename="DSC01.jpg"; filename*=UTF-8''DSC01.jpg`;

  it('stores an original with attachment metadata', async () => {
    const response = await dispatch(`https://johorstudio.com/s/_r2/${ORIG}`, {
      method: 'PUT',
      body: 'jpeg-bytes',
      headers: {
        'x-upload-secret': UPLOAD_SECRET,
        'content-type': 'image/jpeg',
        'content-length': '10',
        'content-disposition': disposition,
      },
    });
    expect(response.status).toBe(201);
    const object = await (await mf.getR2Bucket('GALLERY')).get(ORIG);
    expect(await object?.text()).toBe('jpeg-bytes');
    expect(object?.httpMetadata).toMatchObject({
      contentType: 'image/jpeg',
      contentDisposition: disposition,
      cacheControl: 'public, max-age=31536000, immutable',
    });
  });

  it('rejects originals without auth, image type or attachment header', async () => {
    const base = { method: 'PUT', body: 'x' } as const;
    expect((await dispatch(`https://johorstudio.com/s/_r2/${ORIG}`, base)).status).toBe(403);
    const auth = { 'x-upload-secret': UPLOAD_SECRET, 'content-length': '1' };
    const html = await dispatch(`https://johorstudio.com/s/_r2/${ORIG}`, {
      ...base,
      headers: { ...auth, 'content-type': 'text/html', 'content-disposition': disposition },
    });
    expect(html.status).toBe(415);
    const inline = await dispatch(`https://johorstudio.com/s/_r2/${ORIG}`, {
      ...base,
      headers: { ...auth, 'content-type': 'image/jpeg', 'content-disposition': 'inline' },
    });
    expect(inline.status).toBe(400);
    const badKey = await dispatch('https://johorstudio.com/s/_r2/o/short.jpg', {
      ...base,
      headers: { ...auth, 'content-type': 'image/jpeg', 'content-disposition': disposition },
    });
    expect(badKey.status).toBe(400);
  });

  it('deletes keys (missing keys are fine) and validates the list', async () => {
    const bucket = await mf.getR2Bucket('GALLERY');
    await bucket.put(`t/${KEY}/300.webp`, 'a');
    await bucket.put(ORIG, 'b');
    const unauth = await dispatch('https://johorstudio.com/s/_r2/_delete', {
      method: 'POST',
      body: JSON.stringify({ keys: [ORIG] }),
    });
    expect(unauth.status).toBe(403);

    const response = await dispatch('https://johorstudio.com/s/_r2/_delete', {
      method: 'POST',
      body: JSON.stringify({ keys: [`t/${KEY}/300.webp`, ORIG, `t/${'c'.repeat(40)}/1600.webp`] }),
      headers: { 'x-upload-secret': UPLOAD_SECRET, 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: 3, purged: false });
    expect(await bucket.head(`t/${KEY}/300.webp`)).toBeNull();
    expect(await bucket.head(ORIG)).toBeNull();

    for (const keys of [[], ['not/a/key'], 'x', Array.from({ length: 1001 }, () => ORIG)]) {
      const bad = await dispatch('https://johorstudio.com/s/_r2/_delete', {
        method: 'POST',
        body: JSON.stringify({ keys }),
        headers: { 'x-upload-secret': UPLOAD_SECRET },
      });
      expect(bad.status).toBe(400);
    }
    expect(originCalls).toHaveLength(0);
  });
});

describe('worker offline mode (NAS down)', () => {
  const SLUG = 'tadika-contoh';
  const O1 = `o/${'1'.repeat(40)}.jpg`;
  const O2 = `o/${'2'.repeat(40)}.webp`;
  const BYTES1 = new TextEncoder().encode('first-original-bytes');
  const BYTES2 = new TextEncoder().encode('second');

  function manifest(overrides: Record<string, unknown> = {}) {
    const assets = [
      { id: '11', camera: 'Cam 1', thumb: 'https://cdn.example.com/t/a/300.webp' },
      { id: '12', camera: 'Cam 2', thumb: 'https://cdn.example.com/t/b/300.webp' },
      { id: '13', camera: 'Cam 1', thumb: '/s/t/c/300.webp' },
    ];
    return {
      v: 1,
      kind: 'album',
      slug: SLUG,
      builtAt: '2026-12-06T00:00:00Z',
      resolve: { kind: 'album', album: { slug: SLUG } },
      album: { album: { slug: SLUG }, buckets: [{ key: '2026-12', count: 3 }], total: 3, cameras: ['Cam 1', 'Cam 2'] },
      buckets: { '2026-12': assets, 'f:7': assets.slice(0, 1) },
      folders: { '': { folderId: '7', trail: [], folders: [], assetCount: 1 } },
      zip: {
        allowDownload: true,
        missing: 0,
        files: [
          { id: '11', key: O1, size: BYTES1.length, crc32: crc32(BYTES1), name: 'DSC01.jpg', camera: 'Cam 1', takenAt: '2026-12-05T10:00:00Z' },
          { id: '12', key: O2, size: BYTES2.length, crc32: crc32(BYTES2), name: 'DSC02.webp', camera: 'Cam 2', takenAt: null },
        ],
      },
      ...overrides,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = async (response: { json(): Promise<unknown> }): Promise<any> => response.json();

  async function seed(overrides: Record<string, unknown> = {}) {
    const bucket = await mf.getR2Bucket('GALLERY');
    await bucket.put(`m/${SLUG}.json`, JSON.stringify(manifest(overrides)));
    await bucket.put(O1, BYTES1);
    await bucket.put(O2, BYTES2);
    await bucket.put('w/current.json', JSON.stringify({ prefix: `w/${'f'.repeat(16)}/`, csp: "default-src 'self'" }));
    await bucket.put(`w/${'f'.repeat(16)}/index.html`, '<html>shell</html>', { httpMetadata: { contentType: 'text/html' } });
    await bucket.put(`w/${'f'.repeat(16)}/_app/immutable/app.js`, 'js', {
      httpMetadata: { contentType: 'text/javascript', cacheControl: 'public, max-age=31536000, immutable' },
    });
  }

  it('answers the public API from the manifest when the origin throws or is down', async () => {
    await seed();
    // A dead tunnel surfaces as a thrown fetch (covered in 'worker failure path') or a 5xx.
    originHandler = () => new Response('tunnel down', { status: 503 });
    const album = await dispatch(`https://johorstudio.com/s/api/album/${SLUG}`);
    expect(album.status).toBe(200);
    expect(album.headers.get('x-gallery-offline')).toBe('1');
    expect((await body(album)).total).toBe(3);

    const cam = await body(await dispatch(`https://johorstudio.com/s/api/album/${SLUG}?cam=Cam%201`));
    expect(cam.buckets).toEqual([{ key: '2026-12', count: 2 }]);

    originHandler = () => new Response('bad gateway', { status: 502 });
    const page1 = await body(await dispatch(`https://johorstudio.com/s/api/bucket/2026-12?album=${SLUG}&limit=2`));
    expect(page1.assets.map((asset: { id: string }) => asset.id)).toEqual(['11', '12']);
    expect(page1.nextCursor).toBe('off:2');
    const page2 = await body(await dispatch(`https://johorstudio.com/s/api/bucket/2026-12?album=${SLUG}&limit=2&cursor=off:2`));
    expect(page2).toEqual({ assets: [expect.objectContaining({ id: '13' })], nextCursor: null });
    const folder = await body(await dispatch(`https://johorstudio.com/s/api/bucket/f%3A7?album=${SLUG}`));
    expect(folder.assets).toHaveLength(1);
    expect((await body(await dispatch(`https://johorstudio.com/s/api/album/${SLUG}/folders`))).folderId).toBe('7');
    expect((await body(await dispatch(`https://johorstudio.com/s/api/resolve/${SLUG}`))).kind).toBe('album');
    const asset = await body(await dispatch(`https://johorstudio.com/s/api/asset/13?album=${SLUG}`));
    expect(asset).toEqual({ asset: expect.objectContaining({ id: '13' }), albumSlug: SLUG });

    expect((await dispatch('https://johorstudio.com/s/api/album/nope-nope')).status).toBe(404);
    expect((await dispatch('https://johorstudio.com/s/api/admin/status')).status).toBe(503);
    expect((await dispatch('https://johorstudio.com/s/api/health')).status).toBe(503);
  });

  it('serves the SPA shell with its CSP when the origin is down', async () => {
    await seed();
    originHandler = () => new Response('down', { status: 530 });
    const page = await dispatch(`https://johorstudio.com/s/${SLUG}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('<html>shell</html>');
    expect(page.headers.get('content-security-policy')).toBe("default-src 'self'");
    const js = await dispatch('https://johorstudio.com/s/_app/immutable/app.js');
    expect(await js.text()).toBe('js');
    expect(js.headers.get('content-type')).toBe('text/javascript');
    expect((await dispatch('https://johorstudio.com/s/_app/immutable/missing.js')).status).toBe(404);
  });

  it('online answers still come from the origin', async () => {
    await seed();
    originHandler = () => new Response('{"from":"origin"}', { status: 200 });
    expect(await body(await dispatch(`https://johorstudio.com/s/api/album/${SLUG}`))).toEqual({ from: 'origin' });
  });

  it('builds a valid ZIP64 straight from R2 without the origin', async () => {
    await seed();
    const response = await dispatch('https://johorstudio.com/s/api/zip', {
      method: 'POST',
      body: JSON.stringify({ albumSlug: SLUG }),
      headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gallery-zip')).toBe('r2');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.length).toBe(Number(response.headers.get('content-length')));
    expect(originCalls).toHaveLength(0);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'zip-test-'));
    const file = path.join(dir, 'album.zip');
    writeFileSync(file, bytes);
    expect(execFileSync('unzip', ['-t', file]).toString()).toContain('No errors detected');
    expect(execFileSync('unzip', ['-p', file, 'DSC01.jpg']).toString()).toBe('first-original-bytes');
    expect(execFileSync('unzip', ['-p', file, 'DSC02.webp']).toString()).toBe('second');

    const subset = await dispatch('https://johorstudio.com/s/api/zip', {
      method: 'POST',
      body: JSON.stringify({ albumSlug: SLUG, ids: ['12'] }),
    });
    writeFileSync(file, new Uint8Array(await subset.arrayBuffer()));
    expect(execFileSync('unzip', ['-Z1', file]).toString().trim()).toBe('DSC02.webp');
  });

  it('falls back to the origin when an original is not cached or changed', async () => {
    await seed({ zip: { allowDownload: true, missing: 1, files: [] } });
    originHandler = () => new Response('origin-zip', { status: 200 });
    const missing = await dispatch('https://johorstudio.com/s/api/zip', {
      method: 'POST',
      body: JSON.stringify({ albumSlug: SLUG }),
    });
    expect(await missing.text()).toBe('origin-zip');
    expect(originCalls[0]?.body).toBe(JSON.stringify({ albumSlug: SLUG }));

    await seed();
    await (await mf.getR2Bucket('GALLERY')).put(O1, 'size-changed!!');
    const changed = await dispatch('https://johorstudio.com/s/api/zip', {
      method: 'POST',
      body: JSON.stringify({ albumSlug: SLUG }),
    });
    expect(await changed.text()).toBe('origin-zip');

    await seed({ zip: { allowDownload: false, missing: 0, files: [] } });
    const disabled = await dispatch('https://johorstudio.com/s/api/zip', {
      method: 'POST',
      body: JSON.stringify({ albumSlug: SLUG }),
    });
    expect(disabled.status).toBe(403);
  });

  it('accepts offline objects from the NAS and rejects other keys or types', async () => {
    const put = (key: string, headers: Record<string, string>) =>
      dispatch(`https://johorstudio.com/s/_r2/${key}`, {
        method: 'PUT',
        body: '{}',
        headers: { 'x-upload-secret': UPLOAD_SECRET, ...headers },
      });
    expect((await put(`m/${SLUG}.json`, { 'content-type': 'application/json', 'cache-control': 'no-store' })).status).toBe(201);
    expect((await put('w/current.json', { 'content-type': 'application/json', 'cache-control': 'no-store' })).status).toBe(201);
    expect(
      (await put(`w/${'a'.repeat(16)}/_app/immutable/x.js`, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      })).status,
    ).toBe(201);
    expect((await put(`m/${SLUG}.json`, { 'content-type': 'text/x-shellscript' })).status).toBe(415);
    expect((await put('m/UPPER.json', { 'content-type': 'application/json' })).status).toBe(400);
    expect((await put('w/notahash/x.js', { 'content-type': 'text/javascript' })).status).toBe(400);
  });
});

describe('worker failure path', () => {
  it('returns the BM 502 page when the origin fetch rejects', async () => {
    const response = await worker.fetch(new Request('https://johorstudio.com/s/portal'), {
      ORIGIN: {
        fetch: async () => {
          throw new Error('tunnel down');
        },
      },
      GALLERY: {} as R2Bucket,
      UPLOAD_SECRET,
      ORIGIN_SECRET,
    });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain('Galeri tidak dapat dicapai');
  });
});

describe('admin reset mail', () => {
  const token = 'A'.repeat(43);
  const call = (body: unknown, secret = UPLOAD_SECRET) => {
    const sent: Record<string, unknown>[] = [];
    const env = {
      UPLOAD_SECRET,
      ORIGIN_SECRET,
      ADMIN_MAIL: { send: async (message: Record<string, unknown>) => void sent.push(message) },
    } as unknown as Parameters<typeof worker.fetch>[1];
    const request = new Request('https://johorstudio.com/s/_r2/_reset-mail', {
      method: 'POST',
      headers: { 'X-Upload-Secret': secret },
      body: JSON.stringify(body),
    });
    return worker.fetch(request as never, env).then((response) => ({ status: response.status, sent }));
  };

  it('sends a fixed message with the link in the fragment', async () => {
    const { status, sent } = await call({ to: 'admin@example.com', token });
    expect(status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'admin@example.com' });
    expect(sent[0]?.['text']).toContain(`https://johorstudio.com/s#reset=${token}`);
  });

  it('refuses a wrong secret, several recipients and a malformed token', async () => {
    expect(await call({ to: 'admin@example.com', token }, 'nope')).toEqual({ status: 403, sent: [] });
    expect(await call({ to: 'a@example.com,b@example.com', token })).toEqual({ status: 400, sent: [] });
    expect(await call({ to: 'admin@example.com', token: 'x y' })).toEqual({ status: 400, sent: [] });
  });
});
