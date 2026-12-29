import path from 'node:path';
import { DEFAULT_SCAN_EXCLUDE, normalizeExcludeNames } from './scan/excludes.js';
import { registerSourceMounts, type SourceMount } from './scan/paths.js';

export interface R2Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Cloudflare R2 accepts `auto`; MinIO ignores it. */
  region: string;
}

export type R2Mode = 'off' | 's3' | 'worker';

export interface WorkerUploadConfig {
  /** e.g. https://johorstudio.com/s/_r2 — the Worker route that writes R2. */
  uploadUrl: string;
  /** Sent as X-Upload-Secret. Never committed or logged. */
  secret: string;
}

/** Cloudflare cache purge for the CDN domain (CF_ZONE_ID + CF_PURGE_TOKEN). */
export interface PurgeConfig {
  zoneId: string;
  /** API token with Zone > Cache Purge only. Never committed or logged. */
  token: string;
}

export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  version: string;
  logLevel: string;
  /** Read-only photo root. Required by the scanner/worker CLIs, optional for the API-only server. */
  sourceRoot?: string;
  /** Extra folders shown as top-level folders of SOURCE_ROOT (SOURCE_MOUNTS). */
  sourceMounts: SourceMount[];
  dataDir: string;
  /** SvelteKit build output served at `/s` (default: apps/web/build). */
  webDir: string;
  thumbConcurrency: number;
  /** 0 disables the periodic scan. */
  scanIntervalMin: number;
  /** Directory names (case-insensitive, any depth) that are never scanned. */
  scanExclude: string[];
  /** Trust X-Forwarded-For / CF-Connecting-IP when resolving the client IP. */
  trustProxy: boolean;
  /** ADMIN_EMAIL + ADMIN_USERNAME: the only address that can sign in by email or reset. */
  adminLogin?: { username: string; email: string };
  /** Reject requests that do not carry the Worker's X-Origin-Secret (health is exempt). */
  originSecret?: string;
  /** Prefix in front of `/<derivKey>/<size>.webp` in API responses. */
  thumbBase: string;
  /** R2 public domain (CDN_BASE); assets with a live R2 copy get `<cdnBase>/t/<derivKey>/<size>.webp`. */
  cdnBase?: string;
  /** R2_KEY_SALT: secret for original object keys (`o/<hmac>.<ext>`); unset = originals stay on the NAS. */
  r2KeySalt?: string;
  purge?: PurgeConfig;
  /** SCAN_WATCH: watch hot album folders and scan ~10 s after a change (default on). */
  scanWatch: boolean;
  /** IANA zone used for month/folder buckets. */
  timezone: string;
  r2Mode: R2Mode;
  r2?: R2Config;
  workerUpload?: WorkerUploadConfig;
}

const LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const DEFAULT_WORKER_UPLOAD_URL = 'https://johorstudio.com/s/_r2';
const DEFAULT_THUMB_BASE = '/s/t';
const DEFAULT_TIMEZONE = 'Asia/Kuala_Lumpur';

function positiveInteger(name: string, raw: string | undefined, fallback: number): number {
  const value = Number(raw ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be an integer >= 1, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function resolveDir(value: string): string {
  return path.resolve(value);
}

function booleanFlag(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === '1' || raw.toLowerCase() === 'true') return true;
  if (raw === '0' || raw.toLowerCase() === 'false') return false;
  throw new Error(`${name} must be 0|1|true|false, got ${JSON.stringify(raw)}`);
}

/**
 * R2 is all-or-nothing: a half-configured bucket is treated as "not configured"
 * so jobs are skipped cleanly instead of retrying into a guaranteed failure.
 */
export function loadR2Config(env: NodeJS.ProcessEnv = process.env): R2Config | undefined {
  const endpoint = env.R2_ENDPOINT?.trim();
  const bucket = env.R2_BUCKET?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return undefined;
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: env.R2_REGION?.trim() || 'auto',
  };
}

export function parseScanExclude(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_SCAN_EXCLUDE];
  return normalizeExcludeNames(raw.split(','));
}

function parseTimezone(raw: string | undefined): string {
  const timezone = raw?.trim() || DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new Error(`TIMEZONE is not a valid IANA zone: ${JSON.stringify(timezone)}`);
  }
  return timezone;
}

function parseThumbBase(raw: string | undefined): string {
  const value = (raw?.trim() || DEFAULT_THUMB_BASE).replace(/\/+$/, '');
  if (value === '') throw new Error('THUMB_BASE must not be empty');
  if (!value.startsWith('/') && !/^https?:\/\//.test(value)) {
    throw new Error(`THUMB_BASE must start with / or http(s)://, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** CDN_BASE: optional absolute http(s) origin of the R2 custom domain; empty = off. */
export function parseCdnBase(raw: string | undefined): string | undefined {
  const value = (raw?.trim() ?? '').replace(/\/+$/, '');
  if (value === '') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`CDN_BASE must be an absolute http(s) URL, got ${JSON.stringify(raw)}`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.search || url.hash) {
    throw new Error(`CDN_BASE must be an absolute http(s) URL without query or hash, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function loadR2Mode(
  env: NodeJS.ProcessEnv,
  r2: R2Config | undefined,
): { mode: R2Mode; r2?: R2Config; workerUpload?: WorkerUploadConfig } {
  const explicit = env.R2_MODE?.trim().toLowerCase();
  if (explicit !== undefined && explicit !== '' && explicit !== 'off' && explicit !== 's3' && explicit !== 'worker') {
    throw new Error(`R2_MODE must be off|s3|worker, got ${JSON.stringify(env.R2_MODE)}`);
  }
  const mode: R2Mode = explicit === '' || explicit === undefined ? (r2 ? 's3' : 'off') : (explicit as R2Mode);

  if (mode === 'off') return { mode };
  if (mode === 's3') {
    if (!r2) {
      throw new Error(
        'R2_MODE=s3 requires R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY',
      );
    }
    return { mode, r2 };
  }

  const uploadUrl = (env.WORKER_UPLOAD_URL?.trim() || DEFAULT_WORKER_UPLOAD_URL).replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/.test(uploadUrl)) {
    throw new Error(`WORKER_UPLOAD_URL must be an http(s) URL, got ${JSON.stringify(env.WORKER_UPLOAD_URL)}`);
  }
  const secret = env.UPLOAD_SECRET?.trim();
  if (!secret) throw new Error('R2_MODE=worker requires UPLOAD_SECRET');
  return { mode, workerUpload: { uploadUrl, secret } };
}

/**
 * Config comes from env only (AGENTS §5). Values listed in `.env.example`.
 * Throws on invalid input instead of starting with a half-usable process.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required (see .env.example)');
  }

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer 1-65535, got ${JSON.stringify(env.PORT)}`);
  }

  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!LOG_LEVELS.has(logLevel)) {
    throw new Error(`LOG_LEVEL must be one of ${[...LOG_LEVELS].join('|')}, got ${logLevel}`);
  }

  const scanIntervalMin = Number(env.SCAN_INTERVAL_MIN ?? 10);
  if (!Number.isInteger(scanIntervalMin) || scanIntervalMin < 0) {
    throw new Error(`SCAN_INTERVAL_MIN must be an integer >= 0, got ${JSON.stringify(env.SCAN_INTERVAL_MIN)}`);
  }

  const sourceRoot = env.SOURCE_ROOT?.trim();
  const sourceMounts = parseSourceMounts(env.SOURCE_MOUNTS);
  if (sourceRoot) registerSourceMounts(resolveDir(sourceRoot), sourceMounts);
  const r2 = loadR2Config(env);
  const r2Selection = loadR2Mode(env, r2);
  const originSecret = env.ORIGIN_SECRET?.trim();
  const cdnBase = parseCdnBase(env.CDN_BASE);
  const r2KeySalt = env.R2_KEY_SALT?.trim();
  if (r2KeySalt !== undefined && r2KeySalt !== '' && r2KeySalt.length < 16) {
    throw new Error('R2_KEY_SALT must be at least 16 characters');
  }
  const purge = loadPurgeConfig(env);
  const adminLogin = loadAdminLogin(env);

  return {
    host: env.HOST ?? '0.0.0.0',
    port,
    databaseUrl,
    version: env.APP_VERSION ?? '0.1.0',
    logLevel,
    dataDir: resolveDir(env.DATA_DIR?.trim() || 'data'),
    webDir: resolveDir(env.WEB_DIR?.trim() || 'apps/web/build'),
    thumbConcurrency: positiveInteger('THUMB_CONCURRENCY', env.THUMB_CONCURRENCY, 1),
    scanIntervalMin,
    scanExclude: parseScanExclude(env.SCAN_EXCLUDE),
    sourceMounts,
    trustProxy: booleanFlag('TRUST_PROXY', env.TRUST_PROXY, true),
    thumbBase: parseThumbBase(env.THUMB_BASE),
    timezone: parseTimezone(env.TIMEZONE),
    r2Mode: r2Selection.mode,
    ...(sourceRoot ? { sourceRoot: resolveDir(sourceRoot) } : {}),
    ...(r2Selection.r2 ? { r2: r2Selection.r2 } : {}),
    ...(r2Selection.workerUpload ? { workerUpload: r2Selection.workerUpload } : {}),
    ...(originSecret ? { originSecret } : {}),
    ...(cdnBase ? { cdnBase } : {}),
    ...(r2KeySalt ? { r2KeySalt } : {}),
    ...(purge ? { purge } : {}),
    ...(adminLogin ? { adminLogin } : {}),
    scanWatch: booleanFlag('SCAN_WATCH', env.SCAN_WATCH, true),
  };
}

export function loadAdminLogin(env: NodeJS.ProcessEnv): { username: string; email: string } | undefined {
  const email = env.ADMIN_EMAIL?.trim().toLowerCase() ?? '';
  if (email === '') return undefined;
  if (email.length > 254 || !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) {
    throw new Error('ADMIN_EMAIL must be one email address');
  }
  return { email, username: env.ADMIN_USERNAME?.trim() || 'rafi' };
}

/** Both or neither: a half-configured purge is an error, not a silent no-op. */
export function loadPurgeConfig(env: NodeJS.ProcessEnv): PurgeConfig | undefined {
  const zoneId = env.CF_ZONE_ID?.trim() ?? '';
  const token = env.CF_PURGE_TOKEN?.trim() ?? '';
  if (zoneId === '' && token === '') return undefined;
  if (zoneId === '' || token === '') throw new Error('CF_ZONE_ID and CF_PURGE_TOKEN must be set together');
  if (!/^[a-f0-9]{32}$/.test(zoneId)) throw new Error('CF_ZONE_ID must be a 32-character hex zone id');
  return { zoneId, token };
}

const MOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/;

/** `name=/abs/path[,name2=/abs/path2]`; names become top-level folder names. */
export function parseSourceMounts(raw: string | undefined): SourceMount[] {
  if (!raw || raw.trim() === '') return [];
  const mounts: SourceMount[] = [];
  for (const part of raw.split(',')) {
    const index = part.indexOf('=');
    const name = part.slice(0, index).trim();
    const root = part.slice(index + 1).trim();
    if (index < 1 || !MOUNT_NAME.test(name) || name.endsWith('.') || !path.isAbsolute(root)) {
      throw new Error(`SOURCE_MOUNTS entries must be name=/absolute/path, got ${JSON.stringify(part)}`);
    }
    if (mounts.some((mount) => mount.name === name)) throw new Error(`SOURCE_MOUNTS repeats ${name}`);
    mounts.push({ name, root: path.resolve(root) });
  }
  return mounts;
}

export { DEFAULT_SCAN_EXCLUDE };
