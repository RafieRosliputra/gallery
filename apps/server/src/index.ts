import { Pool } from 'pg';
import { buildApp } from './app.js';
import { workerResetMailer } from './auth/password-reset.js';
import { loadConfig } from './config.js';
import {
  createBoss,
  enqueueR2Uploads,
  enqueueThumbnails,
  ensureQueues,
  R2_REPUSH_PRIORITY,
  URGENT_PRIORITY,
} from './jobs/boss.js';
import { createScanController, type ScanController } from './scan/controller.js';
import { hotAlbumFolders } from './scan/hot-folders.js';
import { watchFolders } from './scan/watch.js';
import { startOfflineSync } from './offline/manifest.js';
import { createUploader } from './r2/uploader.js';

const config = loadConfig();
const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 5_000,
});

let boss: ReturnType<typeof createBoss> | undefined;
let scan: ScanController | undefined;

if (config.sourceRoot) {
  try {
    boss = createBoss(config.databaseUrl);
    await boss.start();
    await ensureQueues(boss);
    scan = createScanController({
      pool,
      boss,
      sourceRoot: config.sourceRoot,
      dataDir: config.dataDir,
      excludeDirectories: config.scanExclude,
      logger: {
        info: (message) => console.log(message),
        error: (message) => console.error(message),
      },
    });
  } catch (error) {
    console.error('scanner: pg-boss failed to start; periodic scan and rescan are disabled', error);
    await boss?.stop({ graceful: false }).catch(() => undefined);
    boss = undefined;
    scan = undefined;
  }
}

const app = buildApp({
  pool,
  version: config.version,
  logger: { level: config.logLevel },
  trustProxy: config.trustProxy,
  ...(config.adminLogin ? { adminLogin: config.adminLogin } : {}),
  ...(config.workerUpload ? { sendResetMail: workerResetMailer(config.workerUpload) } : {}),
  dataDir: config.dataDir,
  webDir: config.webDir,
  thumbBase: config.thumbBase,
  ...(config.cdnBase ? { cdnBase: config.cdnBase } : {}),
  r2Originals: Boolean(config.r2KeySalt && config.r2Mode !== 'off'),
  timezone: config.timezone,
  r2Enabled: config.r2Mode !== 'off',
  excludeDirectories: config.scanExclude,
  ...(config.originSecret ? { originSecret: config.originSecret } : {}),
  ...(config.sourceRoot ? { sourceRoot: config.sourceRoot } : {}),
  ...(scan ? { triggerScan: () => scan.trigger(), triggerRootsScan: (roots) => scan.triggerRoots(roots) } : {}),
  ...(boss ? { enqueueUrgentThumbs: (ids: string[]) => enqueueThumbnails(boss!, ids, URGENT_PRIORITY) } : {}),
  ...(boss && config.r2Mode !== 'off'
    ? { enqueueR2Pushes: (ids: string[]) => enqueueR2Uploads(boss!, ids, R2_REPUSH_PRIORITY) }
    : {}),
});

if (scan && config.scanIntervalMin > 0) {
  scan.start(config.scanIntervalMin);
  app.log.info(`periodic scan: every ${config.scanIntervalMin} min`);
}

let stopWatch: () => void = () => undefined;
let stopOffline: () => void = () => undefined;

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  stopWatch();
  stopOffline();
  scan?.stop();
  await app.close();
  await boss?.stop({ graceful: false }).catch(() => undefined);
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdown(signal)
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        app.log.error({ err: error }, 'shutdown failed');
        process.exit(1);
      });
  });
}

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error({ err: error }, 'failed to start server');
  await pool.end();
  process.exit(1);
}

// Offline copy (album manifests + SPA shell) in R2, so the Worker can serve the
// gallery and its ZIPs while the NAS is off. Only with a CDN (R2 public domain).
const offlineUploader = config.cdnBase ? createUploader(config) : undefined;
if (offlineUploader?.putObject) {
  stopOffline = startOfflineSync({
    app,
    pool,
    uploader: offlineUploader,
    webDir: config.webDir,
    ...(config.originSecret ? { originSecret: config.originSecret } : {}),
    logger: { info: (message) => app.log.info(message), error: (message) => app.log.error(message) },
  });
}

// Only after the server listens: watching must never delay or block the start.
if (scan && config.scanWatch && config.sourceRoot) {
  const controller = scan;
  const sourceRoot = config.sourceRoot;
  stopWatch = watchFolders({
    listFolders: () => hotAlbumFolders(pool, sourceRoot),
    trigger: () => controller.trigger(),
    logger: { info: (message) => app.log.info(message), error: (message) => app.log.error(message) },
  });
}
