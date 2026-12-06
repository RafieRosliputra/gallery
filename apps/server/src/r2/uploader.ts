import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DeleteObjectsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { R2Config, WorkerUploadConfig } from '../config.js';
import { r2Key } from '../api/urls.js';
import { derivativeDirectory } from '../thumbs/generate.js';

export const R2_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const R2_CONTENT_TYPE = 'image/webp';

export { r2Key };

/** Larger originals stay on the NAS (Worker request body limit is 100 MB). */
export const MAX_ORIGINAL_BYTES = 95 * 1024 * 1024;

export interface OriginalUpload {
  /** The original's bytes (read once by the job, which also takes its CRC-32). */
  body: Buffer;
  key: string;
  mime: string;
  /** Download name for Content-Disposition. */
  filename: string;
}

export interface R2Uploader {
  upload(derivKey: string, dataDir: string): Promise<string[]>;
  /** S3 mode only: originals are too large to pass through the Worker. */
  uploadOriginal?(original: OriginalUpload): Promise<void>;
  /** Deleting a missing key is not an error. Returns keys that failed. */
  deleteKeys?(keys: string[]): Promise<{ failed: { key: string; message: string }[] }>;
  /** Offline objects: album manifests (`m/…`) and the web shell (`w/…`). */
  putObject?(key: string, body: Buffer, contentType: string, cacheControl: string): Promise<void>;
}

/**
 * R2 key of an original: `o/<hmac-sha256(salt, derivKey) hex[0..40]>.<ext>`.
 * Thumbnail URLs expose derivKey, so the original's key must not be derivable
 * from it without the secret salt.
 */
export function originalKey(salt: string, derivKey: string, sourcePath: string): string {
  const digest = createHmac('sha256', salt).update(derivKey).digest('hex').slice(0, 40);
  const ext = path.posix.extname(sourcePath).toLowerCase().replace(/[^a-z0-9.]/g, '');
  return `o/${digest}${ext}`;
}

/** RFC 6266 attachment header: ASCII fallback + UTF-8 name. */
export function attachmentDisposition(filename: string): string {
  const clean = filename.replace(/["\\\r\n]/g, '');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_') || 'photo';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

const SIZES = ['300', '1600'] as const;

export function createS3Uploader(config: R2Config): R2Uploader {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  return {
    async upload(derivKey: string, dataDir: string): Promise<string[]> {
      const directory = derivativeDirectory(dataDir, derivKey);
      const keys: string[] = [];
      for (const size of SIZES) {
        const body = await readFile(path.join(directory, `${size}.webp`));
        const key = r2Key(derivKey, size);
        await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: body,
            ContentType: R2_CONTENT_TYPE,
            CacheControl: R2_CACHE_CONTROL,
          }),
        );
        keys.push(key);
      }
      return keys;
    },

    async uploadOriginal(original: OriginalUpload): Promise<void> {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: original.key,
          Body: original.body,
          ContentType: original.mime,
          ContentDisposition: attachmentDisposition(original.filename),
          CacheControl: R2_CACHE_CONTROL,
        }),
      );
    },

    async putObject(key: string, body: Buffer, contentType: string, cacheControl: string): Promise<void> {
      await client.send(
        new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentType: contentType, CacheControl: cacheControl }),
      );
    },

    async deleteKeys(keys: string[]): Promise<{ failed: { key: string; message: string }[] }> {
      const failed: { key: string; message: string }[] = [];
      for (let offset = 0; offset < keys.length; offset += 1000) {
        const batch = keys.slice(offset, offset + 1000);
        const result = await client.send(
          new DeleteObjectsCommand({
            Bucket: config.bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        for (const error of result.Errors ?? []) {
          if (error.Key) failed.push({ key: error.Key, message: `${error.Code ?? 'Error'} ${error.Message ?? ''}`.trim() });
        }
      }
      return { failed };
    },
  };
}

/**
 * R2_MODE=worker: upload through the Cloudflare Worker route (PUT /s/_r2/<key>)
 * so the NAS never needs R2 credentials. The Worker keeps its own R2 binding.
 */
export function createWorkerUploader(config: WorkerUploadConfig): R2Uploader {
  return {
    async upload(derivKey: string, dataDir: string): Promise<string[]> {
      const directory = derivativeDirectory(dataDir, derivKey);
      const keys: string[] = [];
      for (const size of SIZES) {
        const body = await readFile(path.join(directory, `${size}.webp`));
        const key = r2Key(derivKey, size);
        const response = await fetch(`${config.uploadUrl}/${key}`, {
          method: 'PUT',
          headers: {
            'X-Upload-Secret': config.secret,
            'Content-Type': R2_CONTENT_TYPE,
          },
          body,
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => '')).slice(0, 200);
          throw new Error(`worker upload ${key} failed: ${response.status}${detail ? ` ${detail}` : ''}`);
        }
        keys.push(key);
      }
      return keys;
    },

    async uploadOriginal(original: OriginalUpload): Promise<void> {
      // The Worker needs a known length to stream into R2; one original at a time.
      const body = original.body;
      if (body.byteLength > MAX_ORIGINAL_BYTES) throw new Error(`original too large: ${body.byteLength} bytes`);
      const response = await fetch(`${config.uploadUrl}/${original.key}`, {
        method: 'PUT',
        headers: {
          'X-Upload-Secret': config.secret,
          'Content-Type': original.mime,
          'Content-Disposition': attachmentDisposition(original.filename),
        },
        body,
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`worker upload ${original.key} failed: ${response.status}${detail ? ` ${detail}` : ''}`);
      }
    },

    async putObject(key: string, body: Buffer, contentType: string, cacheControl: string): Promise<void> {
      const response = await fetch(`${config.uploadUrl}/${key}`, {
        method: 'PUT',
        headers: { 'X-Upload-Secret': config.secret, 'Content-Type': contentType, 'Cache-Control': cacheControl },
        body,
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`worker upload ${key} failed: ${response.status}${detail ? ` ${detail}` : ''}`);
      }
    },

    async deleteKeys(keys: string[]): Promise<{ failed: { key: string; message: string }[] }> {
      const failed: { key: string; message: string }[] = [];
      for (let offset = 0; offset < keys.length; offset += 1000) {
        const batch = keys.slice(offset, offset + 1000);
        try {
          const response = await fetch(`${config.uploadUrl}/_delete`, {
            method: 'POST',
            headers: { 'X-Upload-Secret': config.secret, 'Content-Type': 'application/json' },
            body: JSON.stringify({ keys: batch }),
            signal: AbortSignal.timeout(60_000),
          });
          if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200);
            throw new Error(`worker delete failed: ${response.status}${detail ? ` ${detail}` : ''}`);
          }
        } catch (error) {
          for (const key of batch) failed.push({ key, message: (error as Error).message });
        }
      }
      return { failed };
    },
  };
}

export function createUploader(config: {
  r2Mode: 'off' | 's3' | 'worker';
  r2?: R2Config;
  workerUpload?: WorkerUploadConfig;
}): R2Uploader | undefined {
  if (config.r2Mode === 's3' && config.r2) return createS3Uploader(config.r2);
  if (config.r2Mode === 'worker' && config.workerUpload) return createWorkerUploader(config.workerUpload);
  return undefined;
}
