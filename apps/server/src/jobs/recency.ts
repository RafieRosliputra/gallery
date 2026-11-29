/**
 * Storage policy: clients look at an event in the first weeks, so only recent
 * photos get work done up front.
 * - Thumbnails are made automatically for photos from the last 30 days; older
 *   ones are made on demand, when someone opens them.
 * - Thumbnails go up to R2 (edge cache) only for the last 60 days; older ones
 *   are served from the NAS through the Worker fallback. The R2 bucket has a
 *   lifecycle rule that removes objects 60 days after upload.
 */
export const THUMB_RECENT_DAYS = 30;
export const R2_RECENT_DAYS = 60;

/**
 * SQL boolean: the photo's activity date (taken, or copied to the NAS, whichever
 * is later) is within `days`. A taken date in the future is a wrong camera clock,
 * so it falls back to the file time. `days` must be a trusted integer.
 */
export function recentSql(days: number, alias = ''): string {
  if (!Number.isInteger(days) || days < 0) throw new Error('recentSql: days must be a non-negative integer');
  const a = alias ? `${alias}.` : '';
  return (
    `(CASE WHEN ${a}taken_at IS NULL OR ${a}taken_at > now() + interval '1 day' THEN ${a}mtime ` +
    `ELSE GREATEST(${a}taken_at, ${a}mtime) END) >= now() - interval '${days} days'`
  );
}
