import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { AdminSessionResponse } from '@gallery/shared';
import { consumePasswordReset, createPasswordReset, type SendResetMail } from './password-reset.js';
import { validateNewPassword, verifyAgainstDummy, verifyPassword } from './passwords.js';
import { checkLoginBlock, clearLoginFailures, recordLoginFailure } from './rate-limit.js';
import {
  createSession,
  destroyExpiredSessions,
  destroySession,
  findSession,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
} from './sessions.js';
import './types.js';

export interface AuthDeps {
  pool: Pool;
  trustProxy: boolean;
  /** Fixed in the server env (ADMIN_EMAIL); there is deliberately no API to change it. */
  adminLogin?: { username: string; email: string };
  sendResetMail?: SendResetMail;
}

const COOKIE_OPTIONS = {
  path: '/s',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
} as const;

const INVALID_CREDENTIALS = 'Wrong username, email or password.';
const INVALID_LINK = 'This reset link is invalid or has expired. Request a new one.';
const RATE_LIMITED = 'Too many sign-in attempts. Try again in 15 minutes.';

export function clientIp(request: FastifyRequest, trustProxy: boolean): string {
  if (!trustProxy) return request.socket.remoteAddress ?? 'unknown';
  const cloudflare = request.headers['cf-connecting-ip'];
  if (typeof cloudflare === 'string' && cloudflare.trim() !== '') return cloudflare.trim();
  return request.ip;
}

function credentials(body: unknown): { username: string; password: string } | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const username = record['username'];
  const password = record['password'];
  if (typeof username !== 'string' || typeof password !== 'string') return null;
  if (username.length === 0 || username.length > 254 || password.length === 0 || password.length > 1_024) {
    return null;
  }
  return { username, password };
}

function sameEmail(input: string, deps: AuthDeps): boolean {
  return deps.adminLogin !== undefined && input.trim().toLowerCase() === deps.adminLogin.email;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthDeps): void {
  app.post('/s/api/auth/login', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = credentials(request.body);
    if (!input) {
      return reply.code(400).send({ error: 'bad_request', message: 'Username and password are required.' });
    }

    const ip = clientIp(request, deps.trustProxy);
    const block = await checkLoginBlock(deps.pool, ip);
    if (block.blocked) {
      return reply
        .code(429)
        .header('Retry-After', String(block.retryAfterSeconds))
        .send({ error: 'rate_limited', message: RATE_LIMITED });
    }

    const username = deps.adminLogin && sameEmail(input.username, deps) ? deps.adminLogin.username : input.username;
    const { rows } = await deps.pool.query<{ id: string; username: string; pw_hash: string }>(
      'SELECT id, username, pw_hash FROM admin WHERE username = $1',
      [username],
    );
    const admin = rows[0];
    let valid = false;
    if (admin) valid = await verifyPassword(admin.pw_hash, input.password);
    else await verifyAgainstDummy(input.password);

    if (!admin || !valid) {
      await recordLoginFailure(deps.pool, ip);
      request.log.warn({ ip, username: input.username }, 'login failed');
      return reply.code(401).send({ error: 'invalid_credentials', message: INVALID_CREDENTIALS });
    }

    await clearLoginFailures(deps.pool, ip);
    await destroyExpiredSessions(deps.pool).catch(() => undefined);
    const userAgent = request.headers['user-agent'];
    const session = await createSession(deps.pool, admin.id, {
      ip,
      ...(typeof userAgent === 'string' ? { userAgent } : {}),
    });
    reply.setCookie(SESSION_COOKIE, session.token, {
      ...COOKIE_OPTIONS,
      maxAge: SESSION_TTL_SECONDS,
    });

    const body: AdminSessionResponse = { admin: { id: admin.id, username: admin.username } };
    return reply.send(body);
  });

  // Same answer for every address, so it never reveals the admin email.
  app.post('/s/api/auth/forgot', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const email = (request.body as { email?: unknown } | null)?.email;
    if (typeof email !== 'string' || email.length === 0 || email.length > 254) {
      return reply.code(400).send({ error: 'bad_request', message: 'Email is required.' });
    }
    if (!deps.adminLogin || !deps.sendResetMail) {
      return reply.code(503).send({ error: 'unavailable', message: 'Password reset is not set up on this server.' });
    }
    if (sameEmail(email, deps)) {
      const { username, email: to } = deps.adminLogin;
      const send = deps.sendResetMail;
      // Not awaited: response time must not reveal a match either.
      void (async () => {
        const token = await createPasswordReset(deps.pool, username);
        if (token) await send(to, token);
        else request.log.warn('password reset not sent: hourly limit or missing admin');
      })().catch((error: unknown) => request.log.error({ err: error }, 'password reset email failed'));
    }
    return reply.code(202).send({ ok: true });
  });

  app.post('/s/api/auth/reset', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = (request.body ?? {}) as { token?: unknown; password?: unknown };
    if (typeof input.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.token) || typeof input.password !== 'string') {
      return reply.code(400).send({ error: 'invalid_link', message: INVALID_LINK });
    }
    const problem = validateNewPassword(input.password);
    if (problem) return reply.code(400).send({ error: 'bad_password', message: problem });
    if (!(await consumePasswordReset(deps.pool, input.token, input.password))) {
      return reply.code(400).send({ error: 'invalid_link', message: INVALID_LINK });
    }
    await clearLoginFailures(deps.pool, clientIp(request, deps.trustProxy));
    return reply.code(204).send();
  });

  app.post('/s/api/auth/logout', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const token = request.cookies[SESSION_COOKIE];
    if (typeof token === 'string' && token !== '') await destroySession(deps.pool, token);
    reply.clearCookie(SESSION_COOKIE, COOKIE_OPTIONS);
    return reply.code(204).send();
  });

  app.get('/s/api/auth/session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const session = await requireAdmin(request, reply, deps);
    if (!session) return reply;
    const body: AdminSessionResponse = {
      admin: { id: session.adminId, username: session.username },
    };
    return reply.send(body);
  });
}

/**
 * Shared preHandler for every /s/api/admin/* route. Returns the session, or
 * sends 401 and returns null. Sessions are checked against Postgres on each
 * request, so logout/revocation is immediate.
 */
export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AuthDeps,
): Promise<import('./sessions.js').AdminSession | null> {
  reply.header('Cache-Control', 'no-store');
  const token = request.cookies[SESSION_COOKIE];
  if (typeof token !== 'string' || token === '') {
    reply.code(401).send({ error: 'unauthorized', message: 'Session is invalid or has expired.' });
    return null;
  }
  const session = await findSession(deps.pool, token);
  if (!session) {
    reply.clearCookie(SESSION_COOKIE, COOKIE_OPTIONS);
    reply.code(401).send({ error: 'unauthorized', message: 'Session is invalid or has expired.' });
    return null;
  }
  request.adminSession = session;
  return session;
}

/** Best-effort session lookup for endpoints that are public to admins too. */
export async function optionalAdmin(
  request: FastifyRequest,
  deps: AuthDeps,
): Promise<import('./sessions.js').AdminSession | null> {
  const token = request.cookies[SESSION_COOKIE];
  if (typeof token !== 'string' || token === '') return null;
  return findSession(deps.pool, token);
}
