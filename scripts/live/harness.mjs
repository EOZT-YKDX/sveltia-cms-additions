/**
 * What the live tests share: the service on the in-memory platform, requests to it, its admin and
 * users, a clock that can be moved ahead, and the checks with their report.
 */
/* eslint-disable no-console */
import { Kysely } from 'kysely';

import { createApp } from '../../lib/core/app.js';
import { getDataKeys } from '../../lib/core/crypto/data-key.js';
import { github } from '../../lib/git/github/index.js';
import { createMemoryPlatform } from '../../lib/platforms/memory/index.js';
import { createNodeSqliteDialect } from '../../lib/platforms/memory/sqlite.js';

/**
 * @import { GitProvider } from '../../lib/core/git-provider.js';
 */

/**
 * Admin secret of the service under test.
 */
export const ADMIN_SECRET = 'live-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';

const RealDate = Date;

/**
 * Get the real time, whatever the clock the service sees says.
 * @returns {number} Time.
 */
export const realNow = RealDate.now.bind(RealDate);

/**
 * The clock the service sees, both `Date.now()` and `new Date()`, which a test moves ahead with
 * `offset`, e.g. past a token’s expiry.
 */
export const clock = { offset: 0 };

/**
 * `Date`, with the shifted clock. A function sharing `Date.prototype` rather than a subclass, so
 * `Date()` still works without `new` and every date, however made, is an `instanceof Date`.
 * @param {any[]} args Arguments.
 * @returns {Date | string} Date, or the date as a string when called without `new`.
 */
function ShiftedDate(...args) {
  if (!new.target) {
    return new RealDate(realNow() + clock.offset).toString();
  }

  return Reflect.construct(RealDate, args.length ? args : [realNow() + clock.offset], new.target);
}

ShiftedDate.prototype = RealDate.prototype;
RealDate.prototype.constructor = ShiftedDate;
Object.setPrototypeOf(ShiftedDate, RealDate);
/**
 * Get the shifted time.
 * @returns {number} Time.
 */
ShiftedDate.now = () => realNow() + clock.offset;
globalThis.Date = /** @type {any} */ (ShiftedDate);

/**
 * Read a JSON response.
 * @param {Response} response Response.
 * @returns {Promise<any>} Body.
 */
export const json = async (response) => response.json();

/**
 * Read the error code of a response.
 * @param {Response} response Response.
 * @returns {Promise<string | undefined>} Code.
 */
export const code = async (response) => (await response.json()).error?.code;

/**
 * Create the service on the in-memory platform, with GitHub and the provider under test.
 * @param {GitProvider} provider Provider under test.
 * @returns {Promise<any>} Service: `send` a request, `runJobs`, `getKeys` derived from the data
 * key, `signInAdmin`, `createUser`, `getGit` of a session, and its `memory` platform and `db`.
 */
export const createService = async (provider) => {
  const env = { ADMIN_SECRET };
  const memory = createMemoryPlatform({ gitProviders: [github, provider] });
  const app = createApp(memory.platform, { gitProviders: memory.gitProviders });
  const db = new Kysely({ dialect: createNodeSqliteDialect(memory.database) });
  const prehash = 'a'.repeat(43);

  /**
   * Send a request to the service.
   * @param {string} method Method.
   * @param {string} path Path.
   * @param {{ body?: any, token?: string }} [options] Options.
   * @returns {Promise<Response>} Response.
   */
  const send = async (method, path, { body, token } = {}) =>
    app.fetch(
      new Request(`https://additions.example${path}`, {
        method,
        headers: {
          'CF-Connecting-IP': '198.51.100.1',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );

  /**
   * Sign the admin in, e.g. again after moving the clock past their session.
   * @returns {Promise<string>} Session token.
   */
  const signInAdmin = async () =>
    (await json(await send('POST', '/v1/auth/sign-in', { body: { username: 'admin', prehash } })))
      .session_token;

  await send('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash },
    token: ADMIN_SECRET,
  });

  const service = {
    memory,
    db,
    send,
    signInAdmin,
    adminToken: await signInAdmin(),
    /**
     * Run the jobs that are due.
     * @returns {Promise<number | null>} When the next one is due.
     */
    runJobs: () => memory.runJobs(env),
    /**
     * Get the keys derived from the data key.
     * @returns {Promise<any>} Keys.
     */
    getKeys: async () => (await getDataKeys(db, ADMIN_SECRET)).keys,
    /**
     * Create a user who has set their own password, and sign them in.
     * @param {string} username Username.
     * @param {string} role Role.
     * @returns {Promise<{ id: string, session: string }>} User and session token.
     */
    createUser: async (username, role) => {
      const temporary = 'b'.repeat(43);
      const { user } = await json(
        await send('POST', '/v1/users', {
          body: { username, name: username, role, prehash: temporary },
          token: service.adminToken,
        }),
      );
      const signedIn = await json(
        await send('POST', '/v1/auth/sign-in', { body: { username, prehash: temporary } }),
      );
      const { session_token: session } = await json(
        await send('POST', '/v1/auth/password', {
          body: { current_prehash: temporary, new_prehash: 'c'.repeat(43) },
          token: signedIn.session_token,
        }),
      );

      return { id: user.id, session };
    },
    /**
     * Get the Git token of a session.
     * @param {string} token Session token.
     * @returns {Promise<any>} Git token.
     */
    getGit: async (token) => (await json(await send('GET', '/v1/auth/session', { token }))).git,
  };

  return service;
};

/**
 * Create the checks of a run, and their report.
 * @returns {{ check: (name: string, fn: () => Promise<void>) => Promise<void>,
 * info: (line: string) => void, report: (title: string) => never }} Checks: `check` runs one and
 * records whether it passed, `info` records a finding, and `report` prints them all and exits,
 * failing if a check did.
 */
export const createChecks = () => {
  /** @type {string[]} */
  const results = [];

  return {
    /**
     * Run a check and record whether it passed.
     * @param {string} name Name.
     * @param {() => Promise<void>} fn Check.
     */
    check: async (name, fn) => {
      try {
        await fn();
        results.push(`PASS ${name}`);
      } catch (error) {
        results.push(`FAIL ${name}: ${error.message.split('\n').slice(0, 4).join(' | ')}`);
      }
    },
    /**
     * Record a finding.
     * @param {string} line Finding.
     */
    info: (line) => {
      results.push(`INFO ${line}`);
    },
    /**
     * Print the results and exit, failing if a check did.
     * @param {string} title Title, e.g. the instance tested.
     * @returns {never} Nothing, as the process exits.
     */
    report: (title) => {
      console.log(`${title}:\n${results.join('\n')}`);
      process.exit(results.some((line) => line.startsWith('FAIL')) ? 1 : 0);
    },
  };
};
