import type { PurgeConfig } from '../config.js';

/** Cloudflare accepts at most 30 URLs per purge-by-URL call on this plan. */
export const PURGE_BATCH_SIZE = 30;

export type Purger = (urls: string[]) => Promise<void>;

/**
 * Removes deleted R2 objects from the CDN edge cache, so a file that was
 * deleted or replaced on the NAS stops being served right away.
 */
export function createPurger(config: PurgeConfig, fetchImpl: typeof fetch = fetch): Purger {
  return async (urls: string[]): Promise<void> => {
    for (let offset = 0; offset < urls.length; offset += PURGE_BATCH_SIZE) {
      const files = urls.slice(offset, offset + PURGE_BATCH_SIZE);
      const response = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${config.zoneId}/purge_cache`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ files }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`cdn purge failed: ${response.status}${detail ? ` ${detail}` : ''}`);
      }
    }
  };
}
