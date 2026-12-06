import path from 'node:path';
import type { AssetItem } from '@gallery/shared';
import { cdnUrl, originalUrl, thumbUrl, type DerivativeSize } from './urls.js';

export interface AssetRow {
  id: string;
  deriv_key: string;
  w: number | null;
  h: number | null;
  /** pg returns Date; JSON aggregates over the same column return an ISO string. */
  taken_at: Date | string | null;
  camera: string | null;
  thumbhash: string | null;
  mime: string;
  /** Source path; only its file name is exposed. */
  path?: string;
  /** `r2_until > now()`: the R2 copy exists, so the CDN URL is safe to hand out. */
  r2_live?: boolean | null;
  /** R2 key of the original, when it was pushed with the derivatives. */
  r2_orig_key?: string | null;
}

/** SELECT expression for `AssetRow.r2_live` (pass the table alias if the query uses one). */
export function r2LiveSql(alias = ''): string {
  const a = alias ? `${alias}.` : '';
  return `(${a}r2_until IS NOT NULL AND ${a}r2_until > now())`;
}

export function toAssetItem(row: AssetRow, thumbBase: string, albumSlug?: string, cdnBase?: string): AssetItem {
  const url = (size: DerivativeSize): string =>
    cdnBase && row.r2_live ? cdnUrl(cdnBase, row.deriv_key, size) : thumbUrl(thumbBase, row.deriv_key, size);
  const item: AssetItem = {
    id: row.id,
    w: row.w,
    h: row.h,
    takenAt: row.taken_at ? new Date(row.taken_at).toISOString() : null,
    camera: row.camera,
    thumbhash: row.thumbhash,
    mime: row.mime,
    thumb: url('300'),
    preview: url('1600'),
  };
  if (albumSlug) item.original = originalUrl(row.id, albumSlug);
  if (cdnBase && row.r2_live && row.r2_orig_key) item.originalCdn = `${cdnBase}/${row.r2_orig_key}`;
  if (row.path) item.name = path.posix.basename(row.path);
  return item;
}
