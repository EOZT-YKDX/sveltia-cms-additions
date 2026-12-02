import { getAdminSecretStatus } from './admin-secret.js';
import { getDataKeys } from './crypto/data-key.js';
import { getSetting, setSetting } from './settings.js';
import { deleteJobRow, getJobRow, putJobRow } from './store/jobs.js';

/**
 * Tokens of a provider that can’t mint one per request, e.g. GitLab, whose admin gives the service
 * a token per role, e.g. a project access token. Everyone with the role shares it, so it can’t be
 * revoked for one person: the service rotates it instead, whenever someone loses access, and on a
 * schedule. See {@link GitProvider.tokenModel}.
 * @import { Database, DataKeys } from '../types.js';
 * @import { GitProvider } from './git-provider.js';
 */

/**
 * Setting with the roles whose tokens are waiting to be rotated, e.g. after someone lost access
 * while the provider was down.
 */
export const PENDING_ROTATION_SETTING = 'token_rotation_pending';

/**
 * Name of the job that rotates the stored tokens, on a schedule and when a rotation failed.
 */
const TOKEN_ROTATION_JOB = 'token_rotation';

/**
 * Longest wait before a rotation that failed is tried again.
 */
const MAX_RETRY_DELAY = 15 * 60 * 1000;

/**
 * How soon a rotation that couldn’t be done is tried again, at first.
 */
const RETRY_DELAY = 60 * 1000;

/**
 * Every role whose token can be rotated. A provider maps them to its tokens, e.g. an admin and an
 * editor share the editor’s.
 */
export const ALL_ROLES = ['admin', 'editor', 'viewer'];

/**
 * Check whether a provider keeps a token per role rather than minting one per request.
 * @param {GitProvider} provider Provider.
 * @returns {boolean} Result.
 */
export const usesStoredTokens = (provider) => provider.tokenModel === 'stored';

/**
 * Rotations waiting to be done, with the ID of the last request, which tells a request made while
 * a rotation is in progress from those it covers.
 * @typedef {{ roles: string[], requestId: string | null }} PendingRotation
 */

/**
 * Get the rotations waiting to be done.
 * @param {Database} db Database.
 * @returns {Promise<PendingRotation>} Rotations.
 */
const getPendingRotation = async (db) => {
  /** @type {PendingRotation | string[] | undefined} */
  const value = await getSetting(db, PENDING_ROTATION_SETTING);

  // An empty list is what saving a new connection leaves
  return Array.isArray(value) || !value ? { roles: value ?? [], requestId: null } : value;
};

/**
 * Get the roles whose tokens are waiting to be rotated.
 * @param {Database} db Database.
 * @returns {Promise<string[]>} Roles.
 */
const getPendingRoles = async (db) => (await getPendingRotation(db)).roles;

/**
 * Count the roles whose tokens are waiting to be rotated.
 * @param {Database} db Database.
 * @returns {Promise<number>} Count.
 */
export const countPendingRotations = async (db) => (await getPendingRoles(db)).length;

/**
 * Rotate the tokens waiting to be rotated, if the provider is connected. Those that couldn’t be
 * rotated stay pending.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<number>} Number of roles still pending.
 */
export const rotatePendingTokens = async (db, keys, provider) => {
  const { roles, requestId } = await getPendingRotation(db);

  if (!roles.length) {
    return 0;
  }

  const connection = await provider.connect(db, keys);

  // Without the connection, its tokens are gone from the service, and nothing is left to rotate;
  // setting it up again gives the service new ones
  if (!connection) {
    await setSetting(db, PENDING_ROTATION_SETTING, { roles: [], requestId: null });

    return 0;
  }

  if (!connection.rotateTokens) {
    return roles.length;
  }

  try {
    await connection.rotateTokens(roles);
  } catch {
    return roles.length;
  }

  // A request made meanwhile, e.g. for someone who lost access once a token had been rotated and
  // handed to them, is kept whole for the next run
  const latest = await getPendingRotation(db);

  if (latest.requestId !== requestId) {
    return latest.roles.length;
  }

  await setSetting(db, PENDING_ROTATION_SETTING, { roles: [], requestId: null });

  return 0;
};

/**
 * Ask for the tokens of some roles to be rotated, e.g. after someone with one of them lost access,
 * and rotate them right away if possible.
 * @param {Database} db Database.
 * @param {DataKeys | undefined} keys Keys derived from the data key. Without them, the rotation
 * waits for the next run of the jobs.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string[]} roles Roles.
 * @returns {Promise<number>} Number of roles still pending.
 */
export const requestTokenRotation = async (db, keys, provider, roles) => {
  const pending = await getPendingRoles(db);

  await setSetting(db, PENDING_ROTATION_SETTING, {
    roles: [...new Set([...pending, ...roles])],
    requestId: crypto.randomUUID(),
  });

  return keys ? rotatePendingTokens(db, keys, provider) : countPendingRotations(db);
};

/**
 * Schedule a run of the rotation by a given time, unless one is due earlier.
 * @param {Database} db Database.
 * @param {number} at Time.
 * @returns {Promise<number | null>} Time of the run, if this call scheduled it.
 */
export const scheduleTokenRotation = async (db, at) => {
  const scheduled = await getJobRow(db, TOKEN_ROTATION_JOB);

  if (scheduled && scheduled.due_at <= at && scheduled.due_at >= Date.now()) {
    return null;
  }

  await putJobRow(db, { name: TOKEN_ROTATION_JOB, due_at: at, attempts: 0 });

  return at;
};

/**
 * Rotate the stored tokens if a run is due: those waiting to be rotated, and those due on the
 * provider’s schedule, e.g. a week after the last rotation or before they expire. The next run is
 * then due at the provider’s next rotation, or after a backoff while it keeps failing.
 * @param {Database} db Database.
 * @param {string | undefined} adminSecret `ADMIN_SECRET`, which unlocks the data key.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<void>}
 */
export const runTokenRotation = async (db, adminSecret, provider) => {
  const job = await getJobRow(db, TOKEN_ROTATION_JOB);

  if (!job || job.due_at > Date.now()) {
    return;
  }

  // Left from a provider the site no longer uses, e.g. after moving from GitLab
  if (!usesStoredTokens(provider)) {
    await deleteJobRow(db, TOKEN_ROTATION_JOB);

    return;
  }

  const state =
    getAdminSecretStatus(adminSecret) === 'ok'
      ? await getDataKeys(db, /** @type {string} */ (adminSecret))
      : null;
  const connection = state?.status === 'ok' ? await provider.connect(db, state.keys) : null;

  // Nothing to rotate until the connection is set up again, which schedules the job anew
  if (state?.status === 'ok' && !connection) {
    await deleteJobRow(db, TOKEN_ROTATION_JOB);

    return;
  }

  let failed = !connection;

  if (connection && state?.status === 'ok') {
    failed = (await rotatePendingTokens(db, state.keys, provider)) > 0;

    try {
      await connection.rotateDueTokens?.();
    } catch {
      failed = true;
    }
  }

  const nextScheduled = connection?.getNextRotationAt?.() ?? null;

  if (failed) {
    const retryAt = Date.now() + Math.min(2 ** (job.attempts + 1) * RETRY_DELAY, MAX_RETRY_DELAY);

    await putJobRow(db, {
      name: TOKEN_ROTATION_JOB,
      due_at: nextScheduled === null ? retryAt : Math.min(retryAt, nextScheduled),
      attempts: job.attempts + 1,
    });

    return;
  }

  if (nextScheduled === null) {
    await deleteJobRow(db, TOKEN_ROTATION_JOB);
  } else {
    await putJobRow(db, {
      name: TOKEN_ROTATION_JOB,
      // Never in the past, which would run the job over and over
      due_at: Math.max(nextScheduled, Date.now() + RETRY_DELAY),
      attempts: 0,
    });
  }
};
