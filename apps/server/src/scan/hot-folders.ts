import type { Pool } from 'pg';
import { R2_RECENT_DAYS, recentSql } from '../jobs/recency.js';
import { resolveInside } from './paths.js';

/**
 * Album folders whose files matter for the R2 cache right now: they hold a
 * photo that is cached in R2 or recent enough to be pushed. Absolute paths
 * (SOURCE_MOUNTS resolved), for the folder watcher.
 */
export async function hotAlbumFolders(pool: Pool, sourceRoot: string): Promise<string[]> {
  const { rows } = await pool.query<{ path: string }>(
    `SELECT f.path FROM folder f
     WHERE f.id IN (SELECT s.fid FROM album al CROSS JOIN LATERAL album_scope(al.id) s)
       AND EXISTS (
         SELECT 1 FROM asset a
         WHERE a.folder_id = f.id AND a.deleted_at IS NULL
           AND ((a.r2_until IS NOT NULL AND a.r2_until > now()) OR ${recentSql(R2_RECENT_DAYS, 'a')})
       )
     ORDER BY f.path`,
  );
  const folders: string[] = [];
  for (const row of rows) {
    try {
      folders.push(row.path === '.' ? sourceRoot : resolveInside(sourceRoot, row.path));
    } catch {
      // A stored path that no longer resolves safely is skipped, never watched.
    }
  }
  return folders;
}
