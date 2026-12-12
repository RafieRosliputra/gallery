import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { enqueueThumbnails, URGENT_PRIORITY } from '../jobs/boss.js';
import type { ScanRoot } from './files.js';
import { recentSql, THUMB_RECENT_DAYS } from '../jobs/recency.js';
import { scanLibrary } from './scanner.js';

export interface ScanControllerOptions {
  pool: Pool;
  boss: PgBoss;
  sourceRoot: string;
  dataDir: string;
  excludeDirectories: string[];
  logger?: { info: (message: string) => void; error: (message: string) => void };
}

export interface ScanController {
  /** false when a pass is already running in this process. */
  trigger(): Promise<boolean>;
  /** Scan only these folders (album rescan); new photos get thumbnails first. false when busy. */
  triggerRoots(roots: ScanRoot[]): Promise<boolean>;
  start(intervalMinutes: number): void;
  stop(): void;
}

/**
 * One scanner loop shared by the CLI/periodic timer and the admin rescan button.
 * `scanLibrary` itself takes a Postgres advisory lock, so two app instances
 * (or the CLI and the server) never scan at the same time.
 */
export function createScanController(options: ScanControllerOptions): ScanController {
  let running = false;
  let timer: NodeJS.Timeout | undefined;

  const run = async (roots?: ScanRoot[]): Promise<boolean> => {
    if (running) return false;
    running = true;
    try {
      await scanLibrary({
        pool: options.pool,
        sourceRoot: options.sourceRoot,
        dataDir: options.dataDir,
        excludeDirectories: options.excludeDirectories,
        ...(roots ? { roots } : {}),
        onAssetsChanged: async (assetIds) => {
          if (roots) {
            // Album rescan: the admin asked for these now, whatever their date.
            const { rows } = await options.pool.query<{ id: string }>(
              `UPDATE asset SET thumb_attempts = 0, thumb_queued_at = now()
               WHERE id = ANY($1::bigint[]) AND thumb_ok = false
               RETURNING id::text AS id`,
              [assetIds],
            );
            if (rows.length > 0) await enqueueThumbnails(options.boss, rows.map((row) => row.id), URGENT_PRIORITY);
            return;
          }
          // Only recent photos get thumbnails now; older ones are made when opened.
          const { rows } = await options.pool.query<{ id: string }>(
            `UPDATE asset SET thumb_queued_at = now()
             WHERE id = ANY($1::bigint[]) AND ${recentSql(THUMB_RECENT_DAYS)}
             RETURNING id::text AS id`,
            [assetIds],
          );
          if (rows.length > 0) await enqueueThumbnails(options.boss, rows.map((row) => row.id));
        },
        ...(options.logger ? { logger: options.logger } : {}),
      });
      return true;
    } catch (error) {
      options.logger?.error(`scan failed: ${(error as Error).message}`);
      return false;
    } finally {
      running = false;
    }
  };

  return {
    async trigger(): Promise<boolean> {
      if (running) return false;
      void run();
      return true;
    },
    async triggerRoots(roots: ScanRoot[]): Promise<boolean> {
      if (running) return false;
      void run(roots);
      return true;
    },
    start(intervalMinutes: number): void {
      if (timer) return;
      timer = setInterval(() => void run(), intervalMinutes * 60_000);
      timer.unref();
      void run();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
