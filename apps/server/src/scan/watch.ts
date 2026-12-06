import { watch, type FSWatcher } from 'node:fs';

export interface FolderWatchOptions {
  /**
   * Absolute folders to watch, each NON-recursively. Called at start and every
   * `refreshMs`, so new album folders join and expired ones leave the set.
   */
  listFolders: () => Promise<string[]>;
  /** Starts a scan; resolves false when a scan is already running. */
  trigger: () => Promise<boolean>;
  /** Quiet period after the last change before scanning (copying a card takes a while). */
  debounceMs?: number;
  /** Retry delay while a scan is still running. */
  retryMs?: number;
  /** How often the folder set is refreshed. */
  refreshMs?: number;
  /** Safety cap on inotify watches (the host allows ~90k for every app). */
  maxFolders?: number;
  logger?: { info: (message: string) => void; error: (message: string) => void };
  /** Injected in tests. */
  watchImpl?: typeof watch;
}

const IGNORED = /(^|[/\\])(\.|~\$)|\.(tmp|part|partial)$/i;

/**
 * Watches only the folders that matter for the R2 cache (album folders with
 * recent or cached photos) and runs the incremental scan shortly after a file
 * there is added, changed, moved or deleted (docs/PLAN-r2-cache.md § 3.4).
 *
 * Never watches the whole library: a recursive watch walks every directory of
 * the HDD synchronously and blocked the server start (incident 2026-12-06).
 * Each folder is one plain inotify watch; the periodic scan stays the safety
 * net for everything else. Returns stop().
 */
export function watchFolders(options: FolderWatchOptions): () => void {
  const debounceMs = options.debounceMs ?? 10_000;
  const retryMs = options.retryMs ?? 15_000;
  const refreshMs = options.refreshMs ?? 10 * 60_000;
  const maxFolders = options.maxFolders ?? 5_000;
  const watchImpl = options.watchImpl ?? watch;
  const watchers = new Map<string, FSWatcher>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const schedule = (delay: number): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      options
        .trigger()
        .then((started) => {
          // A scan already running may have walked past the change: run once more after it.
          if (!started) schedule(retryMs);
        })
        .catch((error: unknown) => options.logger?.error(`watch: scan trigger failed: ${(error as Error).message}`));
    }, delay);
    timer.unref();
  };

  const add = (folder: string): void => {
    try {
      const watcher = watchImpl(folder, { persistent: false }, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : '';
        if (IGNORED.test(name)) return;
        schedule(debounceMs);
      });
      watcher.on('error', () => {
        // Folder deleted or renamed: that is a change too; the next refresh drops it.
        watcher.close();
        watchers.delete(folder);
        schedule(debounceMs);
      });
      watchers.set(folder, watcher);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') options.logger?.error(`watch: cannot watch ${folder}: ${(error as Error).message}`);
    }
  };

  const refresh = async (): Promise<void> => {
    if (stopped) return;
    try {
      const wanted = new Set((await options.listFolders()).slice(0, maxFolders));
      for (const [folder, watcher] of watchers) {
        if (!wanted.has(folder)) {
          watcher.close();
          watchers.delete(folder);
        }
      }
      for (const folder of wanted) if (!watchers.has(folder) && !stopped) add(folder);
      options.logger?.info(`watch: ${watchers.size} album folder(s), scan ${debounceMs / 1000}s after a change`);
    } catch (error) {
      options.logger?.error(`watch: refresh failed: ${(error as Error).message} (periodic scan still runs)`);
    }
  };

  void refresh();
  const refresher = setInterval(() => void refresh(), refreshMs);
  refresher.unref();

  return () => {
    stopped = true;
    clearInterval(refresher);
    if (timer) clearTimeout(timer);
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
}
