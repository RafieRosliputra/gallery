/**
 * Storage policy: clients look at an event in the first weeks, so only recent
 * photos get work done up front.
 * - Thumbnails are made automatically for photos from the last 30 days; older
 *   ones are made on demand, when someone opens them.
 * - Thumbnails go up to R2 (edge cache) automatically for the last 60 days.
 *   An older photo goes up when someone opens it (re-push).
 * - `asset.r2_until` records how long the R2 copy lives: a recent photo
 *   R2_FIRST_DAYS, a re-push R2_REPUSH_DAYS. The bucket lifecycle rule
 *   (61 days after upload) is only a safety net for orphans; the DB date is
 *   always earlier, so a CDN URL never points at a deleted object.
 */
export const THUMB_RECENT_DAYS = 30;
export const R2_RECENT_DAYS = 60;
export const R2_FIRST_DAYS = 60;
export const R2_REPUSH_DAYS = 30;

/** SQL interval expression: how long a fresh R2 copy of this asset lives. */
export function r2TtlSql(alias = ''): string {
  return (
    `make_interval(days => CASE WHEN ${recentSql(R2_RECENT_DAYS, alias)} ` +
    `THEN ${R2_FIRST_DAYS} ELSE ${R2_REPUSH_DAYS} END)`
  );
}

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
