import { beforeAll, describe, expect, test } from 'vitest';

import { createApp } from '../../core/app.js';

import { createMemoryPlatform } from './index.js';

/**
 * The core on a platform that can’t send email, where signing in with a link sent by email can’t
 * be turned on, whatever the sender.
 */

const ADMIN_SECRET = 'test-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const env = { ADMIN_SECRET };
const memory = createMemoryPlatform();
const app = createApp(memory.platform, { gitProviders: memory.gitProviders });

/**
 * Send a JSON request.
 * @param {string} method Method.
 * @param {string} path Path.
 * @param {{ body?: Record<string, any>, token?: string, origin?: string }} [options] Options.
 * @returns {Promise<Response>} Response.
 */
const send = (method, path, { body, token, origin } = {}) =>
  app.fetch(
    new Request(`https://additions.example${path}`, {
      method,
      headers: {
        'CF-Connecting-IP': '198.51.100.1',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );

/** @type {string} */
let adminToken;

beforeAll(async () => {
  const prehash = crypto.randomUUID().replaceAll('-', '').padEnd(43, 'c');

  await send('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash, allow_origin: true },
    token: ADMIN_SECRET,
    origin: 'https://cms.example',
  });
  adminToken = (
    await (await send('POST', '/v1/auth/sign-in', { body: { username: 'admin', prehash } })).json()
  ).session_token;
});

describe('a platform without email', () => {
  test('says email can’t be sent, and won’t turn the email link on', async () => {
    const saved = await send('PATCH', '/v1/settings', {
      body: { email_sender: { address: 'cms@example.com' } },
      token: adminToken,
    });

    await expect(saved.json()).resolves.toMatchObject({
      email: { available: false, sender: { address: 'cms@example.com', name: '' } },
    });

    const refused = await send('PATCH', '/v1/settings', {
      body: { sign_in_methods: { email: true } },
      token: adminToken,
    });

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({
      error: { code: 'email_sign_in_unavailable' },
    });

    const testEmail = await send('POST', '/v1/settings/email/test', { token: adminToken });

    expect(testEmail.status).toBe(409);
    await expect(testEmail.json()).resolves.toMatchObject({ error: { code: 'email_unavailable' } });
  });

  test('doesn’t offer the email link, even if it was turned on before', async () => {
    // e.g. with the binding removed from the deployment since
    await send('PATCH', '/v1/settings', {
      body: {
        email_sender: { address: 'cms@example.com' },
        cms_page: 'https://cms.example/admin/',
      },
      token: adminToken,
      origin: 'https://cms.example',
    });
    memory.database
      .prepare('INSERT OR REPLACE INTO setting (key, value, updated_at) VALUES (?, ?, ?)')
      .run('sign_in_methods', JSON.stringify({ email: true }), Date.now());

    const version = await (await send('GET', '/version')).json();

    expect(version.sign_in_methods).toEqual(['password']);

    const asked = await send('POST', '/v1/auth/email-link', {
      body: {
        login: 'admin',
        redirect_uri: 'https://cms.example/admin/',
        state: 'cms-state',
        code_challenge: 'a'.repeat(43),
      },
    });

    // The same answer as when a link is sent
    expect(asked.status).toBe(202);
    await memory.settle();
    expect(memory.emails).toEqual([]);
  });
});
