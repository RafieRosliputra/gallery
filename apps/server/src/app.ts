import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import type { Pool } from 'pg';
import type { HealthResponse } from '@gallery/shared';
import { registerAuthRoutes, type AuthDeps } from './auth/routes.js';
import { registerAdminRoutes } from './api/admin.js';
import { registerOriginalRoutes } from './api/originals.js';
import { registerPublicRoutes } from './api/public.js';
import { registerZipRoute } from './api/zip.js';
import { safeEqualString } from './security.js';
import { registerWebStatic } from './web/static.js';

export interface AppOptions {
  pool: Pool;
  version: string;
  logger?: boolean | { level: string };
  /** Default true: the Worker/cloudflared sits in front of Fastify. */
  trustProxy?: boolean;
  /** Admin account that may sign in with, and reset through, this email. */
  adminLogin?: AuthDeps['adminLogin'];
  sendResetMail?: AuthDeps['sendResetMail'];
  /** When set, every request except /s/api/health must carry X-Origin-Secret. */
  originSecret?: string;
  /** DATA_DIR; defaults to `data` relative to the process cwd (read-only API use). */
  dataDir?: string;
  /** WEB_DIR; SvelteKit build output, defaults to `apps/web/build` from the process cwd. */
  webDir?: string;
  sourceRoot?: string;
  thumbBase?: string;
  /** CDN_BASE: R2 public domain for assets with a live R2 copy. */
  cdnBase?: string;
  timezone?: string;
  r2Enabled?: boolean;
  /** SCAN_EXCLUDE names (lower-case); hidden from the admin folder tree. */
  excludeDirectories?: string[];
  triggerScan?: () => Promise<boolean>;
  /** Album "Rescan folder": scan only these folders. */
  triggerRootsScan?: (roots: { path: string; recursive: boolean }[]) => Promise<boolean>;
  /** Queue thumbnails ahead of the backlog (admin "generate now"). */
  enqueueUrgentThumbs?: (assetIds: string[]) => Promise<number>;
  /** Queue R2 pushes for photos shown without a live R2 copy. */
  enqueueR2Pushes?: (assetIds: string[]) => Promise<number>;
  /** Originals are pushed to R2 (S3 mode + R2_KEY_SALT). */
  r2Originals?: boolean;
}

export function buildApp(options: AppOptions): FastifyInstance {
  const trustProxy = options.trustProxy ?? true;
  const app = Fastify({ logger: options.logger ?? false, trustProxy });

  void app.register(cookie);

  const auth: AuthDeps = {
    pool: options.pool,
    trustProxy,
    ...(options.adminLogin ? { adminLogin: options.adminLogin } : {}),
    ...(options.sendResetMail ? { sendResetMail: options.sendResetMail } : {}),
  };

  if (options.originSecret) {
    const secret = options.originSecret;
    app.addHook('onRequest', async (request, reply) => {
      const pathname = request.raw.url?.split('?')[0] ?? '';
      if (pathname === '/s/api/health') return;
      const header = request.headers['x-origin-secret'];
      if (typeof header !== 'string' || !safeEqualString(header, secret)) {
        return reply.code(403).send({ error: 'forbidden', message: 'Permintaan hanya melalui johorstudio.com.' });
      }
    });
  }

  app.get('/s/api/health', async (request, reply) => {
    let db: HealthResponse['db'] = 'down';
    try {
      await options.pool.query('SELECT 1');
      db = 'up';
    } catch (error) {
      request.log.warn({ err: error }, 'health check: database unreachable');
    }

    const body: HealthResponse = { ok: db === 'up', version: options.version, db };
    return reply.code(db === 'up' ? 200 : 503).send(body);
  });

  const dataDir = options.dataDir ?? path.resolve('data');
  const webDir = options.webDir ?? path.resolve('apps/web/build');
  const thumbBase = (options.thumbBase ?? '/s/t').replace(/\/+$/, '');
  const cdnBase = options.cdnBase?.replace(/\/+$/, '') || undefined;
  const timezone = options.timezone ?? 'Asia/Kuala_Lumpur';

  registerAuthRoutes(app, auth);
  registerPublicRoutes(app, {
    pool: options.pool,
    auth,
    thumbBase,
    ...(cdnBase ? { cdnBase } : {}),
    timezone,
    ...(options.enqueueUrgentThumbs ? { enqueueUrgentThumbs: options.enqueueUrgentThumbs } : {}),
    ...(options.enqueueR2Pushes ? { enqueueR2Pushes: options.enqueueR2Pushes } : {}),
    r2Originals: options.r2Originals ?? false,
  });
  registerOriginalRoutes(app, {
    pool: options.pool,
    auth,
    dataDir,
    ...(options.sourceRoot ? { sourceRoot: options.sourceRoot } : {}),
  });
  registerZipRoute(app, {
    pool: options.pool,
    dataDir,
    ...(options.sourceRoot ? { sourceRoot: options.sourceRoot } : {}),
  });
  registerAdminRoutes(app, {
    pool: options.pool,
    auth,
    timezone,
    thumbBase,
    ...(cdnBase ? { cdnBase } : {}),
    r2Enabled: options.r2Enabled ?? false,
    excludeDirectories: options.excludeDirectories ?? [],
    ...(options.triggerScan ? { triggerScan: options.triggerScan } : {}),
    ...(options.triggerRootsScan ? { triggerRootsScan: options.triggerRootsScan } : {}),
    ...(options.enqueueUrgentThumbs ? { enqueueUrgentThumbs: options.enqueueUrgentThumbs } : {}),
  });
  registerWebStatic(app, { root: webDir });

  return app;
}
