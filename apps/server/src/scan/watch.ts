import { watch, type FSWatcher } from 'node:fs';

export interface SourceWatchOptions {
  /** Absolute folders to watch recursively (SOURCE_ROOT and every SOURCE_MOUNTS root). */
  roots: string[];
  /** Starts a scan; resolves false when a scan is already running. */
  trigger: () => Promise<boolean>;
  /** Quiet period after the last change before scanning (copying a card takes a while). */
  debounceMs?: number;
  /** Retry delay while a scan is still running. */
  retryMs?: number;
  logger?: { info: (message: string) => void; error: (message: string) => void };
  /** Injected in tests. */
  watchImpl?: typeof watch;
}

/**
 * Watches the read-only source folders and runs the incremental scan shortly
 * after files are added, changed, moved or deleted, so R2 follows the NAS
 * within seconds instead of SCAN_INTERVAL_MIN (docs/PLAN-r2-cache.md § 3.4).
 * The periodic scan stays as the safety net: a failed watch only logs.
 * Returns stop().
 */
export function watchSource(options: SourceWatchOptions): () => void {
  const debounceMs = options.debounceMs ?? 10_000;
  const retryMs = options.retryMs ?? 15_000;
  const watchImpl = options.watchImpl ?? watch;
  const watchers: FSWatcher[] = [];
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

  for (const root of options.roots) {
    try {
      const watcher = watchImpl(root, { recursive: true, persistent: false }, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : '';
        // Finder/SMB/Syncthing temp files never become assets.
        if (/(^|[/\\])(\.|~\$)|\.(tmp|part|partial)$/i.test(name)) return;
        schedule(debounceMs);
      });
      watcher.on('error', (error: Error) => {
        options.logger?.error(`watch: ${root}: ${error.message} (periodic scan still runs)`);
        watcher.close();
      });
      watchers.push(watcher);
    } catch (error) {
      options.logger?.error(`watch: cannot watch ${root}: ${(error as Error).message} (periodic scan still runs)`);
    }
  }
  if (watchers.length > 0) options.logger?.info(`watch: ${watchers.length} source folder(s), scan ${debounceMs / 1000}s after a change`);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
