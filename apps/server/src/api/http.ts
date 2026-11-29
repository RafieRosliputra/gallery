import type { FastifyReply } from 'fastify';
import type { ApiError } from '@gallery/shared';

export const NOT_FOUND_MESSAGE = 'Link not found.';
export const UNAUTHORIZED_MESSAGE = 'Session is invalid or has expired.';

export function sendError(
  reply: FastifyReply,
  status: number,
  error: string,
  message: string,
): FastifyReply {
  const body: ApiError = { error, message };
  return reply.code(status).send(body);
}

export function parseBigIntId(raw: string): string | null {
  return /^\d{1,19}$/.test(raw) ? raw : null;
}

export function parseLimit(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

export function bodyRecord(body: unknown): Record<string, unknown> | null {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/** `?since=<days>` (1–3650) → the instant that many days ago. Admin timeline only. */
export function sinceDate(query: unknown, now: Date = new Date()): Date | null {
  const raw = bodyRecord(query)?.['since'];
  const days = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > 3650) return null;
  return new Date(now.getTime() - days * 86_400_000);
}
