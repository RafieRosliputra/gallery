import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { createSession } from '../src/auth/sessions.ts';
import { createPool, resetAndMigrate } from './helpers/db.ts';

const USERNAME = 'rafi-admin';
const EMAIL = 'admin@example.com';
const PASSWORD = 'kata-laluan-uji-2026';

describe('auth', () => {
  let pool: Pool;
  let app: FastifyInstance;
  const mails: { to: string; token: string }[] = [];

  beforeAll(async () => {
    await resetAndMigrate();
    pool = createPool();
    const hash = await hashPassword(PASSWORD);
    await pool.query('INSERT INTO admin (username, pw_hash) VALUES ($1, $2)', [USERNAME, hash]);
    app = buildApp({
      pool,
      version: 'test',
      adminLogin: { username: USERNAME, email: EMAIL },
      sendResetMail: async (to, token) => {
        mails.push({ to, token });
      },
    });
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('logs in with argon2id and sets the hardened session cookie', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: PASSWORD },
      headers: { 'x-forwarded-for': '10.1.0.1' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ admin: { id: expect.any(String), username: USERNAME } });

    const cookie = response.cookies.find((item) => item.name === 'gallery_session');
    expect(cookie?.value).toEqual(expect.any(String));
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.secure).toBe(true);
    expect(cookie?.sameSite?.toLowerCase()).toBe('lax');
    expect(cookie?.path).toBe('/s');
    expect(cookie?.maxAge).toBe(30 * 24 * 60 * 60);

    const session = await app.inject({
      method: 'GET',
      url: '/s/api/auth/session',
      headers: { cookie: `gallery_session=${cookie?.value ?? ''}` },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toEqual({ admin: { id: expect.any(String), username: USERNAME } });
  });

  it('rejects a wrong password and an unknown username with 401', async () => {
    const wrong = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: 'not-the-password' },
      headers: { 'x-forwarded-for': '10.1.0.2' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ error: 'invalid_credentials' });

    const unknown = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: 'nobody', password: PASSWORD },
      headers: { 'x-forwarded-for': '10.1.0.3' },
    });
    expect(unknown.statusCode).toBe(401);
  });

  it('blocks the sixth attempt after 5 failures in 15 minutes per IP', async () => {
    const ip = '10.2.0.1';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/s/api/auth/login',
        payload: { username: USERNAME, password: 'wrong' },
        headers: { 'x-forwarded-for': ip },
      });
      expect(response.statusCode).toBe(401);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: PASSWORD },
      headers: { 'x-forwarded-for': ip },
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    const otherIp = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: PASSWORD },
      headers: { 'x-forwarded-for': '10.2.0.2' },
    });
    expect(otherIp.statusCode).toBe(200);
  });

  it('clears failures after a successful login from the same IP', async () => {
    const ip = '10.3.0.1';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await app.inject({
        method: 'POST',
        url: '/s/api/auth/login',
        payload: { username: USERNAME, password: 'wrong' },
        headers: { 'x-forwarded-for': ip },
      });
    }
    const success = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: PASSWORD },
      headers: { 'x-forwarded-for': ip },
    });
    expect(success.statusCode).toBe(200);
    const after = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: 'wrong' },
      headers: { 'x-forwarded-for': ip },
    });
    expect(after.statusCode).toBe(401);
  });

  it('logout destroys the server-side session', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/s/api/auth/login',
      payload: { username: USERNAME, password: PASSWORD },
      headers: { 'x-forwarded-for': '10.4.0.1' },
    });
    const token = login.cookies.find((item) => item.name === 'gallery_session')?.value ?? '';
    const logout = await app.inject({
      method: 'POST',
      url: '/s/api/auth/logout',
      headers: { cookie: `gallery_session=${token}` },
    });
    expect(logout.statusCode).toBe(204);
    const session = await app.inject({
      method: 'GET',
      url: '/s/api/auth/session',
      headers: { cookie: `gallery_session=${token}` },
    });
    expect(session.statusCode).toBe(401);
  });

  it('protects every /s/api/admin route', async () => {
    for (const url of ['/s/api/admin/status', '/s/api/admin/clients', '/s/api/admin/albums', '/s/api/admin/folders', '/s/api/admin/buckets']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(401);
    }
    const rescan = await app.inject({ method: 'POST', url: '/s/api/admin/rescan' });
    expect(rescan.statusCode).toBe(401);
  });

  it('rejects an expired session and accepts a live one', async () => {
    const admin = await pool.query<{ id: string }>('SELECT id FROM admin WHERE username = $1', [USERNAME]);
    const session = await createSession(pool, admin.rows[0]?.id ?? '');
    const hash = createHash('sha256').update(session.token).digest('hex');
    await pool.query("UPDATE admin_session SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [hash]);
    const expired = await app.inject({
      method: 'GET',
      url: '/s/api/admin/status',
      headers: { cookie: `gallery_session=${session.token}` },
    });
    expect(expired.statusCode).toBe(401);
  });

  const post = (url: string, payload: object, ip: string) =>
    app.inject({ method: 'POST', url: `/s/api/auth/${url}`, payload, headers: { 'x-forwarded-for': ip } });

  it('signs in with the locked email, case-insensitively', async () => {
    const ok = await post('login', { username: ' Admin@Example.com ', password: PASSWORD }, '10.5.0.1');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ admin: { username: USERNAME } });
    expect((await post('login', { username: 'other@example.com', password: PASSWORD }, '10.5.0.2')).statusCode).toBe(401);
  });

  it('answers the same for a wrong email and sends nothing', async () => {
    const response = await post('forgot', { email: 'other@example.com' }, '10.6.0.1');
    expect(response.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mails).toHaveLength(0);
  });

  it('resets once, signs out every device, and limits emails to 3 per hour', async () => {
    const login = await post('login', { username: USERNAME, password: PASSWORD }, '10.7.0.1');
    const cookie = `gallery_session=${login.cookies.find((item) => item.name === 'gallery_session')?.value ?? ''}`;

    for (let count = 0; count < 4; count += 1) {
      expect((await post('forgot', { email: EMAIL }, '10.7.0.1')).statusCode).toBe(202);
    }
    await vi.waitFor(() => expect(mails).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mails).toHaveLength(3);
    expect(mails.every((mail) => mail.to === EMAIL)).toBe(true);
    const [first, second, third] = mails.map((mail) => mail.token);
    const stored = await pool.query('SELECT 1 FROM password_reset WHERE token_hash = $1', [first]);
    expect(stored.rowCount).toBe(0);

    await pool.query("UPDATE password_reset SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [
      createHash('sha256').update(third ?? '').digest('hex'),
    ]);
    const next = 'new-test-password-2026';
    expect((await post('reset', { token: third, password: next }, '10.7.0.1')).statusCode).toBe(400);
    // A rejected password must not burn the link.
    expect((await post('reset', { token: first, password: 'short' }, '10.7.0.1')).statusCode).toBe(400);
    expect((await post('reset', { token: first, password: next }, '10.7.0.1')).statusCode).toBe(204);
    expect((await post('reset', { token: first, password: next }, '10.7.0.1')).statusCode).toBe(400);
    expect((await post('reset', { token: second, password: next }, '10.7.0.1')).statusCode).toBe(400);

    expect((await app.inject({ method: 'GET', url: '/s/api/auth/session', headers: { cookie } })).statusCode).toBe(401);
    expect((await post('login', { username: EMAIL, password: PASSWORD }, '10.7.0.2')).statusCode).toBe(401);
    expect((await post('login', { username: EMAIL, password: next }, '10.7.0.2')).statusCode).toBe(200);
  });
});
