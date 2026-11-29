import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { DateIssueGroup, DateIssuesResponse } from '@gallery/shared';
import { bodyRecord, parseBigIntId, sendError } from './http.js';

/** A taken date more than a day ahead is a wrong camera clock. */
const FUTURE = "taken_at > now() + interval '1 day'";

export interface DateRouteDeps {
  pool: Pool;
  guard: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/**
 * Wrong dates: list photos dated in the future, grouped by folder + camera, and
 * fix a group either from the file time or by moving it to a date the admin
 * picks (every photo moves by the same amount, so the order stays). Fixed
 * dates are kept by the scanner (taken_at_fixed) and the camera's value is kept
 * in taken_at_original.
 */
export function registerDateRoutes(app: FastifyInstance, deps: DateRouteDeps): void {
  app.get('/s/api/admin/dates', async (request, reply) => {
    if (!(await deps.guard(request, reply))) return reply;
    const { rows } = await deps.pool.query<{
      folder_id: string;
      path: string;
      camera: string | null;
      count: number;
      first: Date;
      last: Date;
      file_first: Date;
      file_last: Date;
    }>(
      `SELECT a.folder_id::text AS folder_id, f.path, a.camera, count(*)::int AS count,
              min(a.taken_at) AS first, max(a.taken_at) AS last,
              min(a.mtime) AS file_first, max(a.mtime) AS file_last
       FROM asset a JOIN folder f ON f.id = a.folder_id
       WHERE a.deleted_at IS NULL AND a.${FUTURE}
       GROUP BY a.folder_id, f.path, a.camera
       ORDER BY f.path, a.camera NULLS FIRST
       LIMIT 200`,
    );
    const groups: DateIssueGroup[] = rows.map((row) => ({
      folderId: row.folder_id,
      path: row.path,
      camera: row.camera,
      count: row.count,
      first: row.first.toISOString(),
      last: row.last.toISOString(),
      fileFirst: row.file_first.toISOString(),
      fileLast: row.file_last.toISOString(),
    }));
    const body: DateIssuesResponse = { groups };
    return reply.header('Cache-Control', 'no-store').send(body);
  });

  app.post('/s/api/admin/dates/fix', async (request, reply) => {
    if (!(await deps.guard(request, reply))) return reply;
    const body = bodyRecord(request.body);
    const folderId = parseBigIntId(String(body?.['folderId'] ?? ''));
    if (!folderId) return sendError(reply, 400, 'bad_id', 'Invalid folder id.');
    const rawCamera = body?.['camera'];
    if (rawCamera !== null && rawCamera !== undefined && typeof rawCamera !== 'string') {
      return sendError(reply, 400, 'bad_camera', 'Invalid camera.');
    }
    const camera = typeof rawCamera === 'string' ? rawCamera : null;
    const mode = body?.['mode'];
    if (mode !== 'file' && mode !== 'set') return sendError(reply, 400, 'bad_mode', 'mode must be file or set.');

    const scope = `deleted_at IS NULL AND folder_id = $1 AND camera IS NOT DISTINCT FROM $2 AND ${FUTURE}`;
    if (mode === 'file') {
      const result = await deps.pool.query(
        `UPDATE asset SET taken_at_original = COALESCE(taken_at_original, taken_at),
                          taken_at = mtime, taken_at_fixed = true
         WHERE ${scope}`,
        [folderId, camera],
      );
      return reply.send({ fixed: result.rowCount ?? 0 });
    }

    const raw = body?.['date'];
    const date = typeof raw === 'string' ? new Date(raw) : null;
    if (!date || Number.isNaN(date.getTime())) return sendError(reply, 400, 'bad_date', 'Pick a valid date and time.');
    if (date.getTime() > Date.now() + 86_400_000) {
      return sendError(reply, 400, 'bad_date', 'The new date must not be in the future.');
    }
    const result = await deps.pool.query(
      `WITH scope AS (SELECT min(taken_at) AS first FROM asset WHERE ${scope})
       UPDATE asset a SET taken_at_original = COALESCE(a.taken_at_original, a.taken_at),
                          taken_at = a.taken_at + ($3::timestamptz - scope.first), taken_at_fixed = true
       FROM scope
       WHERE scope.first IS NOT NULL AND a.deleted_at IS NULL AND a.folder_id = $1
         AND a.camera IS NOT DISTINCT FROM $2 AND a.taken_at > now() + interval '1 day'`,
      [folderId, camera, date],
    );
    return reply.send({ fixed: result.rowCount ?? 0 });
  });
}
