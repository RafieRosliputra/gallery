import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { startR2Maintenance } from './jobs/r2-maintenance.js';
import { startReconciler } from './jobs/reconcile.js';
import { startWorker } from './jobs/worker.js';
import { createPurger } from './r2/purge.js';
import { createUploader } from './r2/uploader.js';

const config = loadConfig();
if (!config.sourceRoot) {
  console.error('SOURCE_ROOT is required for `npm run worker` (see .env.example)');
  process.exit(1);
}

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: Math.max(4, config.thumbConcurrency + 2),
  connectionTimeoutMillis: 5_000,
});

const uploader = createUploader(config);
const boss = await startWorker({
  databaseUrl: config.databaseUrl,
  pool,
  sourceRoot: config.sourceRoot,
  dataDir: config.dataDir,
  thumbConcurrency: config.thumbConcurrency,
  ...(uploader ? { uploader } : {}),
  ...(config.r2KeySalt ? { r2KeySalt: config.r2KeySalt } : {}),
});

console.info(
  `worker: ready thumbConcurrency=${config.thumbConcurrency} r2=${config.r2Mode} ` +
    `dataDir=${config.dataDir}`,
);

// Re-feeds work lost across restarts (assets still without thumbnails / R2 copies).
const originalsToR2 = Boolean(config.r2KeySalt && uploader?.uploadOriginal);
const stopReconciler = startReconciler({
  pool,
  boss,
  r2Enabled: Boolean(uploader),
  originals: originalsToR2,
  intervalSeconds: 60,
});

// R2 is a cache: expire old copies and take down changed/deleted files (+ CDN purge).
const stopR2Maintenance = uploader
  ? startR2Maintenance({
      pool,
      uploader,
      ...(config.purge ? { purge: createPurger(config.purge) } : {}),
      ...(config.cdnBase ? { cdnBase: config.cdnBase } : {}),
    })
  : () => undefined;
console.info(
  `worker: originals=${originalsToR2 ? 'r2' : 'nas'} purge=${config.purge ? 'on' : 'off'}`,
);

async function shutdown(signal: string): Promise<void> {
  console.info(`worker: ${signal}, draining`);
  stopReconciler();
  stopR2Maintenance();
  await boss.stop({ graceful: true, timeout: 30_000 });
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdown(signal)
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error('worker: shutdown failed', error);
        process.exit(1);
      });
  });
}
