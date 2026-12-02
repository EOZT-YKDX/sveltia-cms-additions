import { requireDataKeys } from '../../core/auth/index.js';
import {
  leaveInstance,
  revokeGitTokensForRequest,
  scheduleTokenRevocation,
} from '../../core/git-tokens.js';
import { HttpError } from '../../core/http/errors.js';
import { countPendingRevocations } from '../../core/store/tokens.js';
import {
  finishConnection,
  getConnectionStatus,
  normalizeInstanceUrl as normalizeUrl,
  readOAuthApplication,
  readRepositoryPath,
  registerConnectionRoutes,
  withOAuthApplication,
} from '../shared/connection.js';

import { fetchGitea, GiteaError, sendGiteaRequest, toBasicAuth } from './api.js';
import {
  getConnectionConfig,
  getConnectionInfo,
  getSettingKeys,
  saveConnection,
} from './settings.js';

/**
 * The routes that connect the service to a Gitea or Forgejo instance, and show the connection to
 * admins: `/v1/setup/{id}` and `/v1/settings/{id}`, e.g. `/v1/setup/gitea`.
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 * @import { GitProvider } from '../../core/git-provider.js';
 * @import { SentOAuthApplication } from '../shared/connection.js';
 * @import { BotAccount, GiteaConfig } from './settings.js';
 */

/**
 * A connection as an admin sent it, checked with the instance.
 * @typedef {Omit<GiteaConfig, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }}
 * SentConnection
 */

/**
 * A repository as the instance describes it to a bot.
 * @typedef {object} RepositoryInfo
 * @property {string} default_branch Default branch.
 * @property {{ admin?: boolean, push?: boolean, pull?: boolean }} [permissions] The bot’s access.
 */

/**
 * A repository, as `owner/name`.
 */
const REPOSITORY_REGEX = /^([\w.-]+)\/([\w.-]+)$/;

/**
 * Normalize the URL of an instance an admin entered: HTTPS only, without a query, a hash or a
 * trailing slash. A path is kept, for an instance served under one.
 * @param {unknown} value Value.
 * @returns {string} URL.
 * @throws {HttpError} If it’s not a valid HTTPS URL.
 */
export const normalizeInstanceUrl = (value) => normalizeUrl(value, { label: 'the Git host' });

/**
 * Read a bot account’s username and password from a request body.
 * @param {any} value Value.
 * @param {'editor' | 'viewer'} bot Bot.
 * @returns {{ login: string, password: string }} Credentials.
 * @throws {HttpError} If they’re missing.
 */
const readBotCredentials = (value, bot) => {
  const { login, password } = value ?? {};

  if (typeof login !== 'string' || !login || typeof password !== 'string' || !password) {
    throw new HttpError(400, 'invalid_body', `The ${bot} bot needs a username and a password.`);
  }

  return { login, password };
};

/**
 * Check a bot account with the instance: its credentials, and its access to the repository, which
 * must be what its role needs and no more. A bot that could administer the repository could change
 * its settings or collaborators with the tokens handed out.
 * @param {string} url URL of the instance.
 * @param {string} repository Repository, as `owner/name`.
 * @param {'editor' | 'viewer'} bot Bot.
 * @param {{ login: string, password: string }} credentials Credentials.
 * @returns {Promise<BotAccount & { defaultBranch: string }>} The account, and the repository’s
 * default branch.
 * @throws {HttpError} If the account can’t be used.
 */
const checkBot = async (url, repository, bot, { login, password }) => {
  const auth = toBasicAuth(login, password);
  /** @type {{ id: number, login: string }} */
  let user;

  try {
    user = await fetchGitea(url, '/user', { auth });
  } catch (error) {
    if (error instanceof GiteaError && [401, 403].includes(error.providerStatus)) {
      throw new HttpError(
        400,
        'invalid_bot_credentials',
        `The Git host doesn’t accept the ${bot} bot’s username and password. A bot account can’t ` +
          'use two-factor authentication.',
      );
    }

    throw error;
  }

  /** @type {RepositoryInfo} */
  let repo;

  try {
    repo = await fetchGitea(url, `/repos/${repository}`, { auth });
  } catch (error) {
    if (error instanceof GiteaError && error.providerStatus === 404) {
      throw new HttpError(
        400,
        'repository_not_found',
        `The ${bot} bot can’t see the repository ${repository}.`,
      );
    }

    throw error;
  }

  const { admin = false, push = false, pull = false } = repo.permissions ?? {};

  if (admin) {
    throw new HttpError(
      400,
      'bot_is_admin',
      `The ${bot} bot must not be an admin of the repository. Give it ` +
        `${bot === 'editor' ? 'write' : 'read'} access only.`,
    );
  }

  if (bot === 'editor' && !push) {
    throw new HttpError(400, 'bot_cannot_write', 'The editor bot needs write access.');
  }

  if (bot === 'viewer' && (push || !pull)) {
    throw new HttpError(400, 'bot_can_write', 'The viewer bot needs read access only.');
  }

  return { login: user.login, id: String(user.id), defaultBranch: repo.default_branch };
};

/**
 * Check what an admin sent to connect the service to an instance, with the instance.
 * @param {Record<string, any>} body Request body.
 * @returns {Promise<SentConnection>} Connection.
 * @throws {HttpError} If it can’t be used.
 */
const readConnection = async (body) => {
  const url = normalizeInstanceUrl(body.url);
  const repo = readRepositoryPath(
    body.repo,
    REPOSITORY_REGEX,
    'The repository must be `owner/name`.',
  );

  const editorCredentials = readBotCredentials(body.editor, 'editor');
  const viewerCredentials = readBotCredentials(body.viewer, 'viewer');

  if (editorCredentials.login.toLowerCase() === viewerCredentials.login.toLowerCase()) {
    throw new HttpError(400, 'same_bot', 'The editor and the viewer need a bot account each.');
  }

  const oauth = readOAuthApplication(body.oauth);
  const version = await sendGiteaRequest(url, '/api/v1/version').catch(() => null);

  if (!version?.ok) {
    throw new HttpError(400, 'invalid_url', 'There is no Gitea or Forgejo instance at this URL.');
  }

  const [editor, viewer, forgejoVersion] = await Promise.all([
    checkBot(url, repo, 'editor', editorCredentials),
    checkBot(url, repo, 'viewer', viewerCredentials),
    // Only Forgejo has this, and only it can limit a token to a repository
    sendGiteaRequest(url, '/api/forgejo/v1/version').catch(() => null),
  ]);

  const [owner, name] = repo.split('/');

  return {
    url,
    owner,
    name,
    repositoryTokens: !!forgejoVersion?.ok,
    editor: { login: editor.login, id: editor.id },
    viewer: { login: viewer.login, id: viewer.id },
    editorPassword: editorCredentials.password,
    viewerPassword: viewerCredentials.password,
    oauth,
  };
};

/**
 * Get the connection’s status for admins, checked with the instance.
 * @param {Context<AppEnv>} c Hono context.
 * @param {GitProvider} provider Provider.
 * @returns {Promise<Record<string, any>>} Status.
 */
const getStatus = async (c, provider) => {
  const db = c.get('db');
  const info = await getConnectionInfo(db, provider.id);

  if (!info) {
    return { status: 'not_connected' };
  }

  const summary = {
    url: info.url,
    repository: `${info.owner}/${info.name}`,
    repository_tokens: info.repositoryTokens,
    bots: { editor: info.editor.login, viewer: info.viewer.login },
    oauth: !!info.clientId,
  };

  return getConnectionStatus({
    summary,
    /**
     * Get the connection with the bots’ passwords.
     * @returns {Promise<GiteaConfig | null>} Connection.
     */
    loadConfig: async () => getConnectionConfig(db, await requireDataKeys(c), provider.id),
    /**
     * Check both bots with the instance.
     * @param {GiteaConfig} config Connection.
     * @returns {Promise<Record<string, any>>} The default branch.
     */
    check: async (config) => {
      const [editor] = await Promise.all([
        checkBot(config.url, summary.repository, 'editor', {
          login: config.editor.login,
          password: config.editorPassword,
        }),
        checkBot(config.url, summary.repository, 'viewer', {
          login: config.viewer.login,
          password: config.viewerPassword,
        }),
      ]);

      return { default_branch: editor.defaultBranch };
    },
  });
};

/**
 * Save a connection an admin sent: revoke the tokens minted so far, with the previous connection,
 * make the provider the site’s, and run the token revocations soon, which also deletes the tokens
 * the service lost track of, e.g. after a re-key.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {GitProvider} provider Provider.
 * @param {SentConnection} sent Connection, as the admin sent it.
 * @param {string | null} actorId Admin, if one is signed in.
 * @returns {Promise<void>}
 */
const applyConnection = async (c, platform, provider, sent, actorId) => {
  const db = c.get('db');
  const keys = await requireDataKeys(c);
  const previous = await getConnectionConfig(db, keys, provider.id);
  const { oauth, ...connection } = sent;
  /** @type {GiteaConfig} */
  const config = withOAuthApplication(connection, oauth, previous);

  try {
    await revokeGitTokensForRequest(c, platform, keys, { everyone: true });
  } catch {
    // Left to the retries
  }

  // A token is revoked through the bot it belongs to, so a bot can’t be swapped for another while
  // its tokens are still waiting to be revoked, e.g. while the instance is down: they’d be looked
  // for under the new bot, and stay usable
  const botChanged =
    !!previous &&
    (previous.url !== config.url ||
      /** @type {const} */ (['editor', 'viewer']).some(
        (bot) =>
          previous[bot].id !== config[bot].id ||
          previous[bot].login.toLowerCase() !== config[bot].login.toLowerCase(),
      ));

  if (
    botChanged &&
    c.get('gitProvider').id === provider.id &&
    (await countPendingRevocations(db, { kind: 'installation' })) > 0
  ) {
    throw new HttpError(
      409,
      'tokens_pending',
      'The tokens of the current bot accounts haven’t all been revoked yet. Try again later.',
    );
  }

  // The users’ own tokens and the OAuth application belong to the instance they came from
  if (previous && previous.url !== config.url) {
    await leaveInstance(db, keys, provider);
  }

  await saveConnection(db, keys, provider.id, config, { actorId });

  await finishConnection(c, platform, {
    provider,
    clientId: config.clientId,
    clientSecretSetting: getSettingKeys(provider.id).clientSecret,
    // Soon, even if a run is due later, e.g. when a token stops being handed out
    jobsAt: await scheduleTokenRevocation(db, { by: Date.now() + 60 * 1000 }),
    actorId,
    meta: { url: config.url, repository: `${config.owner}/${config.name}` },
  });
};

/**
 * Register the routes of a Gitea or Forgejo provider.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 * @param {GitProvider} provider Provider.
 * @returns {void}
 */
export const registerGiteaRoutes = (app, platform, provider) =>
  registerConnectionRoutes(app, platform, {
    provider,
    /**
     * Get the connection.
     * @param {import('../../types.js').Database} db Database.
     * @returns {Promise<unknown>} Connection.
     */
    getConnectionInfo: (db) => getConnectionInfo(db, provider.id),
    readConnection,
    /**
     * Save a connection.
     * @param {Context<AppEnv>} c Hono context.
     * @param {SentConnection} sent Connection.
     * @param {string | null} actorId Admin.
     * @returns {Promise<void>}
     */
    applyConnection: (c, sent, actorId) => applyConnection(c, platform, provider, sent, actorId),
    /**
     * Get the connection’s status.
     * @param {Context<AppEnv>} c Hono context.
     * @returns {Promise<Record<string, any>>} Status.
     */
    getStatus: (c) => getStatus(c, provider),
  });
