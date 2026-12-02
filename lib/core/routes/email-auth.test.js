import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { installFakeGitHub } from '../../test/fake-github.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createPrehash,
  db,
  failEmail,
  forgetRateLimits,
  getSentEmails,
  request,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';
import { toBase64Url, toUtf8 } from '../crypto/encoding.js';

const ORIGIN = 'https://cms.example';
const REDIRECT_URI = `${ORIGIN}/admin/`;
const SENDER = { address: 'cms@example.com', name: 'Example CMS' };

/** @type {Awaited<ReturnType<typeof installFakeGitHub>>} */
let github;
/** @type {string} */
let adminToken;

/**
 * Send an admin request.
 * @param {string} method Method.
 * @param {string} path Path.
 * @param {Record<string, any>} [body] Body.
 * @returns {Promise<Response>} Response.
 */
const asAdmin = (method, path, body) =>
  requestJson(method, path, { body, token: adminToken, origin: ORIGIN });

/**
 * Create a user who can sign in with a link: one with an email, and a password of their own.
 * @param {Record<string, any>} [fields] Fields to create the user with instead.
 * @returns {Promise<any>} User.
 */
const createUser = async (fields = {}) => {
  const { user } = await (
    await asAdmin('POST', '/v1/users', {
      username: 'ada',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'editor',
      prehash: createPrehash(),
      ...fields,
    })
  ).json();

  // As if they had replaced the temporary password
  await db.run(`UPDATE "user" SET "mustChangePassword" = 0 WHERE id = ?`, [user.id]);

  return user;
};

/**
 * Create a PKCE verifier and its challenge.
 * @returns {Promise<{ verifier: string, challenge: string }>} Verifier and challenge.
 */
const createPkce = async () => {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = toBase64Url(await crypto.subtle.digest('SHA-256', toUtf8(verifier)));

  return { verifier, challenge };
};

/**
 * Ask for a link like the CMS.
 * @param {string} login Username or email.
 * @param {object} [options] Options.
 * @param {Record<string, any>} [options.body] Body fields to send instead.
 * @param {string} [options.ip] Client IP address.
 * @returns {Promise<{ response: Response, verifier: string }>} Response, and the PKCE verifier.
 */
const askForLink = async (login, { body = {}, ip } = {}) => {
  const { verifier, challenge } = await createPkce();

  const response = await requestJson('POST', '/v1/auth/email-link', {
    body: {
      login,
      redirect_uri: REDIRECT_URI,
      state: 'cms-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...body,
    },
    ip,
  });

  return { response, verifier };
};

/**
 * Get the link from an email.
 * @param {{ text: string }} email Email.
 * @returns {URL} Link.
 */
const getLink = ({ text }) => new URL(/** @type {string} */ (text.match(/https:\S+/)?.[0]));

/**
 * Exchange the code of a link for a session, like the CMS the link leads back to.
 * @param {URL} link Link.
 * @param {string} verifier PKCE verifier.
 * @returns {Promise<Response>} Response.
 */
const exchange = (link, verifier) =>
  requestJson('POST', '/v1/auth/token', {
    body: {
      grant_type: 'authorization_code',
      code: link.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    },
  });

/**
 * Get the audit log entries of an action.
 * @param {string} action Action.
 * @returns {Promise<any[]>} Entries.
 */
const getAuditEntries = (action) =>
  db.all('SELECT * FROM audit_log WHERE action = ? ORDER BY id', [action]);

beforeEach(async () => {
  await resetState();
  github = await installFakeGitHub();

  const prehash = createPrehash();

  await requestJson('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash, allow_origin: true },
    token: ADMIN_SECRET,
    origin: ORIGIN,
  });
  adminToken = await signIn('admin', prehash);
  await configureGitHubApp(github);
  await asAdmin('PATCH', '/v1/settings', {
    email_sender: SENDER,
    sign_in_methods: { email: true },
    // As the CMS sends it from the page the admin is on
    cms_page: `${REDIRECT_URI}#/settings`,
  });
});

afterEach(() => {
  github.restore();
});

describe('POST /v1/auth/email-link', () => {
  test('sends a link that signs the user in, in the browser that asked for it', async () => {
    const user = await createUser();
    const { response, verifier } = await askForLink('Ada');

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true });

    const emails = await getSentEmails();

    expect(emails).toEqual([
      {
        from: SENDER,
        to: 'ada@example.com',
        subject: 'Sign in to the CMS at cms.example',
        text: expect.stringContaining('as ada:'),
      },
    ]);

    const link = getLink(emails[0]);

    expect(link.origin + link.pathname).toBe(REDIRECT_URI);
    expect(link.searchParams.get('state')).toBe('cms-state');
    await expect(getAuditEntries('auth.email_link')).resolves.toMatchObject([
      { actor_id: null, target: user.id },
    ]);

    const result = await exchange(link, verifier);

    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toMatchObject({
      refresh_token: expect.stringMatching(/\./),
      user: { username: 'ada' },
      git: { kind: 'installation' },
    });

    // Once only
    expect((await exchange(link, verifier)).status).toBe(400);
  });

  test('finds the user by email, whatever its case', async () => {
    await createUser();
    await askForLink(' ADA@Example.com ');

    await expect(getSentEmails()).resolves.toMatchObject([{ to: 'ada@example.com' }]);
  });

  test('doesn’t work without the verifier of the browser that asked for it', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();

    // e.g. someone the email was forwarded to, who asked for a link of their own
    const other = await createPkce();
    const response = await exchange(getLink(email), other.verifier);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_grant' } });
    // The code is gone, so the right verifier doesn’t help any more
    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('gives the same answer, and sends nothing, for someone who can’t have a link', async () => {
    await createUser({ username: 'no-email', email: null });

    const gone = await createUser({ username: 'gone', email: 'gone@example.com' });

    await asAdmin('PATCH', `/v1/users/${gone.id}`, { disabled: true });

    // A temporary password has to be changed first, with the password
    await asAdmin('POST', '/v1/users', {
      username: 'temp',
      name: 'Temp',
      email: 'temp@example.com',
      role: 'editor',
      prehash: createPrehash(),
    });

    const responses = await Promise.all(
      ['nobody', 'nobody@example.com', 'no-email', 'gone', 'temp@example.com'].map(
        async (login) => (await askForLink(login)).response,
      ),
    );

    responses.forEach((response) => {
      expect(response.status).toBe(202);
    });
    await expect(getSentEmails()).resolves.toEqual([]);
  });

  test('stops working after 15 minutes', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();
    const [{ expires_at: expiresAt }] = await db.all('SELECT expires_at FROM auth_code');

    expect(expiresAt - Date.now()).toBeGreaterThan(14 * 60 * 1000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);

    await db.run('UPDATE auth_code SET expires_at = ?', [Date.now() - 1]);

    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('stops working once an admin changes the email address', async () => {
    const user = await createUser();
    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();

    // The same address, written another way, isn’t a change
    await asAdmin('PATCH', `/v1/users/${user.id}`, { email: 'ADA@example.com' });
    await expect(db.all('SELECT * FROM auth_code')).resolves.toHaveLength(1);

    await asAdmin('PATCH', `/v1/users/${user.id}`, { email: 'ada@example.org' });

    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('logs an email that couldn’t be sent, and gives the same answer', async () => {
    const user = await createUser();

    failEmail('recipient_not_allowed');

    const { response } = await askForLink('ada');

    expect(response.status).toBe(202);
    await expect(getSentEmails()).resolves.toEqual([]);
    await expect(getAuditEntries('auth.email_link_failed')).resolves.toMatchObject([
      { target: user.id, meta: JSON.stringify({ error: 'recipient_not_allowed' }) },
    ]);
  });

  test('limits how often a link can be asked for', async () => {
    await createUser();

    const statuses = [];

    for (let index = 0; index < 6; index += 1) {
      // From different clients, so only the limit on the username counts
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await askForLink('ada', { ip: `198.51.100.${index + 10}` })).response.status);
    }

    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    // The same for a username nobody has, so the limit doesn’t tell
    expect((await askForLink('nobody', { ip: '198.51.100.30' })).response.status).toBe(202);
    await expect(getSentEmails()).resolves.toHaveLength(5);
  });

  test('only leads to a domain allowed without a wildcard', async () => {
    await createUser();
    await asAdmin('PATCH', '/v1/settings', { allowed_domains: ['cms.example', '*.example.org'] });

    const { response } = await askForLink('ada', {
      body: { redirect_uri: 'https://www.example.org/admin/' },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'invalid_redirect_uri' },
    });
    await expect(getSentEmails()).resolves.toEqual([]);
  });

  test('only leads to the CMS page an admin has saved the settings from', async () => {
    await createUser();

    /**
     * Get the error code a link to a page is refused with.
     * @param {string} redirectUri Page.
     * @returns {Promise<string | undefined>} Code, or `undefined` if it isn’t refused.
     */
    const getCode = async (redirectUri) => {
      const { response } = await askForLink('ada', { body: { redirect_uri: redirectUri } });

      return response.status === 202 ? undefined : (await response.json()).error.code;
    };

    // Another page on the domain, e.g. one that gives its URL away to an analytics service
    await expect(getCode(`${ORIGIN}/blog/`)).resolves.toBe('unknown_cms_page');
    await expect(getCode(`${REDIRECT_URI}#/collections`)).resolves.toBe('unknown_cms_page');
    // The CMS’s own query is fine
    await expect(getCode(`${REDIRECT_URI}?sign_in=email`)).resolves.toBeUndefined();
    await expect(getSentEmails()).resolves.toHaveLength(1);
  });

  test('sends a user at most 10 links a day, without telling', async () => {
    await createUser();

    const statuses = [];

    for (let index = 0; index < 12; index += 1) {
      // Under every limit but the user’s, as if each request came an hour after the last
      // eslint-disable-next-line no-await-in-loop
      await forgetRateLimits('email_link:login:');
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await askForLink('ada', { ip: `198.51.100.${index + 10}` })).response.status);
    }

    expect(statuses).toEqual(Array(12).fill(202));
    await expect(getSentEmails()).resolves.toHaveLength(10);
  });

  test('checks the request', async () => {
    /**
     * Get the error code of a request.
     * @param {Record<string, any>} body Body fields.
     * @param {string} [login] Login.
     * @returns {Promise<string>} Code.
     */
    const getCode = async (body, login = 'ada') =>
      (await (await askForLink(login, { body })).response.json()).error.code;

    await expect(getCode({}, '')).resolves.toBe('invalid_request');
    await expect(getCode({}, 'a'.repeat(255))).resolves.toBe('invalid_request');
    await expect(getCode({ login: 42 })).resolves.toBe('invalid_request');
    // The link has to lead to an allowed domain
    await expect(getCode({ redirect_uri: 'https://evil.example/admin/' })).resolves.toBe(
      'invalid_redirect_uri',
    );
    await expect(getCode({ code_challenge: 'short' })).resolves.toBe('invalid_request');
    await expect(getCode({ state: 42 })).resolves.toBe('invalid_request');
  });

  test('sends nothing, without saying so, while it’s off or email can’t be sent', async () => {
    await createUser();
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });

    const off = (await askForLink('ada')).response;

    expect(off.status).toBe(202);
    await expect(off.json()).resolves.toEqual({ accepted: true });

    // Turned on, but without a sender any more
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: true } });
    await asAdmin('PATCH', '/v1/settings', { email_sender: null });

    expect((await askForLink('ada')).response.status).toBe(202);
    await expect(getSentEmails()).resolves.toEqual([]);
    await expect(db.all('SELECT * FROM auth_code')).resolves.toEqual([]);
  });
});

describe('/version', () => {
  test('offers the email link while it can work', async () => {
    /**
     * Get the sign-in methods `/version` offers.
     * @param {string} [origin] Origin of the CMS asking, or an empty string for none.
     * @returns {Promise<string[]>} Methods.
     */
    const getMethods = async (origin = ORIGIN) =>
      (await (await request('/version', origin ? { headers: { Origin: origin } } : {})).json())
        .sign_in_methods;

    await expect(getMethods()).resolves.toEqual(['password', 'email']);
    // Not on an origin without a CMS page saved from, where a link would be refused
    await asAdmin('PATCH', '/v1/settings', { allowed_domains: ['cms.example', 'localhost'] });
    await expect(getMethods('http://localhost:5173')).resolves.toEqual(['password']);
    // Listed when the origin isn’t known, e.g. for a request from a script
    await expect(getMethods('')).resolves.toEqual(['password', 'email']);

    await asAdmin('PATCH', '/v1/settings', { email_sender: null });
    await expect(getMethods()).resolves.toEqual(['password']);

    await asAdmin('PATCH', '/v1/settings', { email_sender: SENDER });
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });
    await expect(getMethods()).resolves.toEqual(['password']);
  });
});

describe('email settings', () => {
  test('sets and clears the sender', async () => {
    const response = await asAdmin('PATCH', '/v1/settings', {
      email_sender: { address: 'Robot@Example.com', name: ' Robot ' },
    });

    await expect(response.json()).resolves.toMatchObject({
      email: { available: true, sender: { address: 'robot@example.com', name: 'Robot' } },
    });

    // The name is optional
    await expect(
      (
        await asAdmin('PATCH', '/v1/settings', { email_sender: { address: 'r@example.com' } })
      ).json(),
    ).resolves.toMatchObject({ email: { sender: { address: 'r@example.com', name: '' } } });

    await expect(
      (await asAdmin('PATCH', '/v1/settings', { email_sender: null })).json(),
    ).resolves.toMatchObject({ email: { sender: null } });
  });

  test('checks the sender', async () => {
    /**
     * Get the error code of a sender.
     * @param {unknown} sender Sender.
     * @returns {Promise<string>} Code.
     */
    const getCode = async (sender) =>
      (await (await asAdmin('PATCH', '/v1/settings', { email_sender: sender })).json()).error.code;

    await expect(getCode({})).resolves.toBe('invalid_email_sender');
    await expect(getCode('cms@example.com')).resolves.toBe('invalid_email_sender');
    await expect(getCode({ address: 'not an address' })).resolves.toBe('invalid_email');
    await expect(getCode({ address: 'cms@example.com', name: 'Line\nBreak' })).resolves.toBe(
      'invalid_email_sender',
    );
    await expect(getCode({ address: 'cms@example.com', name: 'x'.repeat(101) })).resolves.toBe(
      'invalid_email_sender',
    );
    await expect(getCode({ address: 'cms@example.com', name: 42 })).resolves.toBe(
      'invalid_email_sender',
    );
  });

  test('turns the email link on only once email can be sent, leaving the others as they are', async () => {
    await asAdmin('PATCH', '/v1/settings', {
      email_sender: null,
      sign_in_methods: { email: false, github: true },
    });

    const refused = await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: true } });

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({
      error: { code: 'email_sign_in_unavailable' },
    });

    // With the sender in the same request
    const response = await asAdmin('PATCH', '/v1/settings', {
      email_sender: SENDER,
      sign_in_methods: { email: true },
    });

    await expect(response.json()).resolves.toMatchObject({
      sign_in_methods: { github: true, email: true },
    });

    // A CMS that only knows the provider’s method leaves the email link on
    await expect(
      (await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { github: false } })).json(),
    ).resolves.toMatchObject({ sign_in_methods: { github: false, email: true } });

    // Neither, or not a boolean
    expect((await asAdmin('PATCH', '/v1/settings', { sign_in_methods: {} })).status).toBe(400);
    expect(
      (await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: 'yes' } })).status,
    ).toBe(400);
  });

  test('sends a test email to the admin', async () => {
    /**
     * Send a test email.
     * @returns {Promise<Response>} Response.
     */
    const sendTest = () => asAdmin('POST', '/v1/settings/email/test');

    const noEmail = await sendTest();

    expect(noEmail.status).toBe(409);
    await expect(noEmail.json()).resolves.toMatchObject({ error: { code: 'no_email' } });

    await db.run(`UPDATE "user" SET email = 'admin@example.com' WHERE username = 'admin'`);

    const response = await sendTest();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ sent: true, to: 'admin@example.com' });
    await expect(getSentEmails()).resolves.toMatchObject([
      { from: SENDER, to: 'admin@example.com', subject: 'Test email from Sveltia CMS Additions' },
    ]);
    await expect(getAuditEntries('settings.email_test')).resolves.toMatchObject([{ meta: null }]);

    // The platform’s reason it couldn’t be sent
    failEmail('sender_not_verified');

    const failed = await sendTest();

    expect(failed.status).toBe(502);
    await expect(failed.json()).resolves.toMatchObject({
      error: { code: 'email_sender_not_verified' },
    });
    await expect(getAuditEntries('settings.email_test')).resolves.toMatchObject([
      { meta: null },
      { meta: JSON.stringify({ error: 'sender_not_verified' }) },
    ]);

    // Without a sender
    failEmail(null);
    await asAdmin('PATCH', '/v1/settings', { email_sender: null });

    const unavailable = await sendTest();

    expect(unavailable.status).toBe(409);
    await expect(unavailable.json()).resolves.toMatchObject({
      error: { code: 'email_unavailable' },
    });
  });

  test('limits the test emails', async () => {
    await db.run(`UPDATE "user" SET email = 'admin@example.com' WHERE username = 'admin'`);

    const statuses = [];

    for (let index = 0; index < 6; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await asAdmin('POST', '/v1/settings/email/test')).status);
    }

    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});
