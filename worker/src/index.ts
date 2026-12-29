// johorstudio-gallery edge worker — route johorstudio.com/s and johorstudio.com/s/*
// - GET /s/t/<key>/<size>.webp → R2 (immutable), fallback to origin
// - PUT /s/_r2/<key>           → R2 write (derivative or original), requires X-Upload-Secret
// - POST /s/_r2/_delete         → R2 delete {keys} + CDN purge, requires X-Upload-Secret
// - POST /s/_r2/_reset-mail     → admin password reset email, requires X-Upload-Secret
// - everything else            → origin app on tnas via Workers VPC (Cloudflare Tunnel), never public
//
// - origin down → public API, SPA shell and ZIPs from the offline copy in R2 (offline.ts)
// - POST /s/api/zip → ZIP straight from R2 when every original is cached there
//
// Secrets (wrangler secret put, never committed): UPLOAD_SECRET, ORIGIN_SECRET,
// CF_PURGE_TOKEN (optional; Zone > Cache Purge only). Vars: CDN_BASE, CF_ZONE_ID.
// No public origin hostname exists; ORIGIN is a Workers VPC service binding.
import { offlineApi, offlineShell, offlineUnavailable, parseZipBody, r2Zip } from './offline';

export interface Env {
  ORIGIN: { fetch: typeof fetch };
  GALLERY: R2Bucket;
  UPLOAD_SECRET: string;
  ORIGIN_SECRET: string;
  /** Public R2 domain, e.g. https://cdn.johorstudio.com (purge URLs). */
  CDN_BASE?: string;
  CF_ZONE_ID?: string;
  CF_PURGE_TOKEN?: string;
  ADMIN_MAIL?: {
    send(message: { from: { email: string; name: string }; to: string; subject: string; text: string }): Promise<unknown>;
  };
}

const ORIGIN_BASE = 'http://app:3000';
const enc = new TextEncoder();
const DERIVATIVE_KEY = /^t\/[a-f0-9]{40}\/(300|1600)\.webp$/;
const UPLOAD_PATH = '/s/_r2/';
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
/** Originals: `o/<hmac 40 hex>.<ext>` (apps/server/src/r2/uploader.ts originalKey). */
const ORIGINAL_KEY = /^o\/[a-f0-9]{40}\.[a-z0-9]{1,5}$/;
/** Workers Paid accepts 100 MB request bodies; keep a margin. */
const MAX_ORIGINAL_BYTES = 95 * 1024 * 1024;
const DELETE_PATH = '/s/_r2/_delete';
const RESET_MAIL_PATH = '/s/_r2/_reset-mail';
/** Offline copy pushed by the NAS: album/client manifests and the SPA shell. */
const MANIFEST_KEY = /^m\/[a-z0-9-]{3,60}\.json$/;
const WEB_KEY = /^w\/(current\.json|[a-f0-9]{16}\/[A-Za-z0-9._@-]+(\/[A-Za-z0-9._@-]+)*)$/;
const MAX_OFFLINE_BYTES = 25 * 1024 * 1024;
const OFFLINE_TYPES = /^(text\/(html|css|javascript|plain)|application\/(json|javascript|manifest\+json|octet-stream)|image\/[a-z0-9.+-]+|font\/[a-z0-9.+-]+)(;\s*charset=utf-8)?$/i;
/** Origin statuses that mean "NAS/tunnel unavailable" rather than an app answer. */
const ORIGIN_DOWN = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);
const MAX_DELETE_KEYS = 1000;
const PURGE_BATCH = 30;
const THUMB_PATH = '/s/t/';
const IMMUTABLE = 'public, max-age=31536000, immutable';

function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}

function text(message: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
  });
}

async function toOrigin(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.ORIGIN_SECRET) return text('Worker tidak dikonfigurasi.', 500);
  const headers = new Headers(req.headers);
  headers.delete('X-Upload-Secret');
  headers.set('X-Origin-Secret', env.ORIGIN_SECRET);
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  const init: RequestInit = { method: req.method, headers, redirect: 'manual' };
  if (req.method !== 'GET' && req.method !== 'HEAD') init.body = req.body;
  const res = await env.ORIGIN.fetch(ORIGIN_BASE + url.pathname + url.search, init);
  const out = new Response(res.body, res);
  if (url.pathname.startsWith('/s/api/')) out.headers.set('Cache-Control', 'no-store');
  return out;
}

/** Original photo: streamed to R2 (known Content-Length), downloaded as attachment. */
async function putOriginal(req: Request, env: Env, key: string): Promise<Response> {
  const length = Number(req.headers.get('content-length') ?? '');
  if (!Number.isInteger(length) || length <= 0) return text('length required', 411);
  if (length > MAX_ORIGINAL_BYTES) return text('payload too large', 413);
  const contentType = req.headers.get('content-type') ?? '';
  if (!/^image\/[a-z0-9.+-]+$/i.test(contentType)) return text('bad content type', 415);
  const disposition = req.headers.get('content-disposition') ?? '';
  if (!disposition.startsWith('attachment;') || disposition.length > 600 || /[\r\n]/.test(disposition)) {
    return text('bad content disposition', 400);
  }
  if (!req.body) return text('length required', 411);
  try {
    await env.GALLERY.put(key, req.body, {
      httpMetadata: { contentType, contentDisposition: disposition, cacheControl: IMMUTABLE },
    });
  } catch {
    return text('storan tidak dapat ditulis', 502);
  }
  return text('ok', 201);
}

/** Deletes keys from R2, then purges their CDN URLs (when a purge token is set). */
async function deleteKeys(req: Request, env: Env): Promise<Response> {
  let keys: unknown;
  try {
    keys = ((await req.json()) as { keys?: unknown }).keys;
  } catch {
    return text('bad json', 400);
  }
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > MAX_DELETE_KEYS ||
    !keys.every(
      (key) =>
        typeof key === 'string' && (DERIVATIVE_KEY.test(key) || ORIGINAL_KEY.test(key) || MANIFEST_KEY.test(key)),
    )
  ) {
    return text('bad keys', 400);
  }
  const list = keys as string[];
  try {
    await env.GALLERY.delete(list);
  } catch {
    return text('storan tidak dapat ditulis', 502);
  }
  let purged = false;
  if (env.CF_PURGE_TOKEN && env.CF_ZONE_ID && env.CDN_BASE) {
    const base = env.CDN_BASE.replace(/\/+$/, '');
    purged = true;
    for (let offset = 0; offset < list.length; offset += PURGE_BATCH) {
      const files = list.slice(offset, offset + PURGE_BATCH).map((key) => `${base}/${key}`);
      try {
        const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/purge_cache`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.CF_PURGE_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ files }),
        });
        if (!res.ok) purged = false;
      } catch {
        purged = false;
      }
    }
  }
  return new Response(JSON.stringify({ deleted: list.length, purged }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Fixed message: callers choose only the recipient and token, never text or link host. */
async function sendResetMail(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { to?: unknown; token?: unknown } | null;
  const to = body?.to;
  const token = body?.token;
  if (typeof to !== 'string' || to.length > 254 || !/^[^\s@,]+@[^\s@,]+$/.test(to)) return text('bad recipient', 400);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return text('bad token', 400);
  if (!env.ADMIN_MAIL) return text('mail not configured', 503);
  try {
    await env.ADMIN_MAIL.send({
      from: { email: 'noreply@johorstudio.com', name: 'JohorStudio' },
      to,
      subject: 'Reset your JohorStudio gallery password',
      text: [
        'Open this link to set a new password for the JohorStudio gallery admin:',
        '',
        // Fragment, so the token never reaches server or proxy logs.
        `https://johorstudio.com/s#reset=${token}`,
        '',
        'The link works once and expires in 30 minutes.',
        'If you did not ask for this, ignore this email. Your password stays the same.',
      ].join('\n'),
    });
  } catch (error) {
    console.error('reset mail failed', (error as { code?: string }).code ?? 'unknown');
    return text('mail failed', 502);
  }
  return text('ok', 202);
}

/** Offline copy object (manifest or web shell file), buffered (small). */
async function putOffline(req: Request, env: Env, key: string): Promise<Response> {
  const contentType = req.headers.get('content-type') ?? '';
  if (!OFFLINE_TYPES.test(contentType)) return text('bad content type', 415);
  const cacheControl = req.headers.get('cache-control') ?? 'no-store';
  if (!/^(no-store|public, max-age=\d{1,8}(, immutable)?)$/.test(cacheControl)) return text('bad cache control', 400);
  const declaredLength = Number(req.headers.get('content-length') ?? '0');
  if (declaredLength > MAX_OFFLINE_BYTES) return text('payload too large', 413);
  try {
    const body = await req.arrayBuffer();
    if (body.byteLength > MAX_OFFLINE_BYTES) return text('payload too large', 413);
    await env.GALLERY.put(key, body, { httpMetadata: { contentType, cacheControl } });
  } catch {
    return text('storan tidak dapat ditulis', 502);
  }
  return text('ok', 201);
}

/** The NAS is unreachable: answer from the offline copy in R2 when possible. */
async function offline(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname.startsWith('/s/api/')) {
    return req.method === 'GET' || req.method === 'HEAD' ? offlineApi(env, url) : offlineUnavailable();
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const shell = await offlineShell(env, url).catch(() => null);
    if (shell) return shell;
  }
  return text('Galeri tidak dapat dicapai buat masa ini.', 502);
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p.startsWith(UPLOAD_PATH)) {
      const supplied = req.headers.get('X-Upload-Secret') ?? '';
      if (!env.UPLOAD_SECRET || !safeEqual(supplied, env.UPLOAD_SECRET)) {
        return text('forbidden', 403);
      }
      if (p === DELETE_PATH) {
        if (req.method !== 'POST') return text('method not allowed', 405);
        return deleteKeys(req, env);
      }
      if (p === RESET_MAIL_PATH) {
        if (req.method !== 'POST') return text('method not allowed', 405);
        return sendResetMail(req, env);
      }
      if (req.method !== 'PUT') return text('method not allowed', 405);
      const key = p.slice(UPLOAD_PATH.length);
      if (ORIGINAL_KEY.test(key)) return putOriginal(req, env, key);
      if ((MANIFEST_KEY.test(key) || WEB_KEY.test(key)) && !key.split('/').includes('..')) {
        return putOffline(req, env, key);
      }
      if (!DERIVATIVE_KEY.test(key)) return text('bad key', 400);
      const declaredLength = Number(req.headers.get('content-length') ?? '0');
      if (declaredLength > MAX_UPLOAD_BYTES) return text('payload too large', 413);
      try {
        // R2 put needs a known length; derivatives are small, so buffer this one body.
        const body = await req.arrayBuffer();
        if (body.byteLength > MAX_UPLOAD_BYTES) return text('payload too large', 413);
        await env.GALLERY.put(key, body, {
          httpMetadata: {
            contentType: 'image/webp',
            cacheControl: IMMUTABLE,
          },
        });
      } catch {
        return text('storan tidak dapat ditulis', 502);
      }
      return text('ok', 201);
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith(THUMB_PATH)) {
      const key = 't/' + p.slice(THUMB_PATH.length);
      if (DERIVATIVE_KEY.test(key)) {
        try {
          const obj = await env.GALLERY.get(key);
          if (obj) {
            const headers = new Headers();
            obj.writeHttpMetadata(headers);
            headers.set('ETag', obj.httpEtag);
            headers.set('Content-Type', 'image/webp');
            headers.set('Cache-Control', IMMUTABLE);
            return new Response(req.method === 'HEAD' ? null : obj.body, { headers });
          }
        } catch {
          // R2 unavailable: fall through to the origin copy instead of failing the page.
        }
      }
    }

    if (req.method === 'POST' && p === '/s/api/zip') {
      const raw = await req.text();
      const zipRequest = parseZipBody(raw);
      if (zipRequest) {
        const fromR2 = await r2Zip(env, zipRequest, ctx ? (promise) => ctx.waitUntil(promise) : undefined).catch(
          () => null,
        );
        if (fromR2) return fromR2;
      }
      try {
        return await toOrigin(new Request(req, { body: raw }), env, url);
      } catch {
        return offlineUnavailable();
      }
    }

    let response: Response;
    try {
      response = await toOrigin(req, env, url);
    } catch {
      return offline(req, env, url);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && ORIGIN_DOWN.has(response.status)) {
      return offline(req, env, url);
    }
    return response;
  },
};
