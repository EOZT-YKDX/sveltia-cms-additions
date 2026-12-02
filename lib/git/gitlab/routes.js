import { requireDataKeys } from '../../core/auth/index.js';
import { leaveInstance, revokeGitTokensForRequest } from '../../core/git-tokens.js';
import { HttpError } from '../../core/http/errors.js';
import { setSetting } from '../../core/settings.js';
import { PENDING_ROTATION_SETTING, scheduleTokenRotation } from '../../core/stored-tokens.js';
import {
  finishConnection,
  getConnectionStatus,
  normalizeInstanceUrl as normalizeUrl,
  readOAuthApplication,
  readRepositoryPath,
  registerConnectionRoutes,
  withOAuthApplication,
} from '../shared/connection.js';

import { encodePath, fetchGitLab, GitLabError, sendGitLabRequest } from './api.js';
import { getRotationDueAt } from './rotation.js';
import {
  getConnectionConfig,
  getConnectionInfo,
  GITLAB_SETTINGS,
  saveConnection,
} from './settings.js';

/**
 * The routes that connect the service to a GitLab project with a token per role, and show the
 * connection to admins: `/v1/setup/gitlab` and `/v1/settings/gitlab`.
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 * @import { GitProvider } from '../../core/git-provider.js';
 * @import { SentOAuthApplication } from '../shared/connection.js';
 * @import { GitLabConfig, StoredTokenInfo } from './settings.js';
 */

/**
 * A connection as an admin sent it, checked with GitLab.
 * @typedef {Omit<GitLabConfig, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }}
 * SentConnection
 */

/**
 * GitLab.com, the instance used when none is given.
 */
const DEFAULT_URL = 'https://gitlab.com';

/**
 * A project path: a namespace, which may be nested, and a name.
 */
const PROJECT_REGEX = /^[\w.-]+(?:\/[\w.-]+)+$/;

/**
 * GitLab’s access levels.
 */
const ACCESS = { reporter: 20, developer: 30, maintainer: 40 };

/**
 * Normalize the URL of an instance an admin entered: HTTPS only, without a query, a hash or a
 * trailing slash. A path is kept, for an instance served under one.
 * @param {unknown} value Value.
 * @returns {string} URL.
 * @throws {HttpError} If it’s not a valid HTTPS URL.
 */
export const normalizeInstanceUrl = (value) =>
  normalizeUrl(value, { label: 'GitLab', defaultUrl: DEFAULT_URL });

/**
 * Check a token with GitLab: that it’s active, that it can rotate itself and use the API its role
 * needs, and that its user has the role’s access to the project and no more. A token with the
 * Maintainer role could change the project’s settings and its protected branches with the tokens
 * handed out.
 * @param {string} url URL of the instance.
 * @param {string} project Project path.
 * @param {'editor' | 'viewer'} bot Role of the token.
 * @param {string} token Token.
 * @returns {Promise<StoredTokenInfo & { project: { id: number, path: string, defaultBranch:
 * string } }>} The token, and the project.
 * @throws {HttpError} If the token can’t be used.
 */
const checkToken = async (url, project, bot, token) => {
  /** @type {{ active?: boolean, scopes?: string[], expires_at?: string | null }} */
  let self;

  try {
    self = await fetchGitLab(url, '/personal_access_tokens/self', { token });
  } catch (error) {
    if (error instanceof GitLabError && [401, 403].includes(error.providerStatus)) {
      throw new HttpError(400, 'invalid_token', `GitLab doesn’t accept the ${bot} token.`);
    }

    throw error;
  }

  const scopes = self.scopes ?? [];
  const canRotate = scopes.includes('api') || scopes.includes('self_rotate');
  const canUseApi =
    bot === 'editor' ? scopes.includes('api') : scopes.some((s) => ['api', 'read_api'].includes(s));

  if (self.active === false) {
    throw new HttpError(400, 'invalid_token', `The ${bot} token has expired or was revoked.`);
  }

  if (!canRotate || !canUseApi) {
    throw new HttpError(
      400,
      'token_scope_missing',
      bot === 'editor'
        ? 'The editor token needs the `api` scope.'
        : 'The viewer token needs the `read_api` and `self_rotate` scopes.',
    );
  }

  /** @type {[{ id: number, username: string }, any]} */
  const [user, repo] = await Promise.all([
    fetchGitLab(url, '/user', { token }),
    fetchGitLab(url, `/projects/${encodePath(project)}`, { token }).catch((error) => {
      if (error instanceof GitLabError && error.providerStatus === 404) {
        throw new HttpError(
          400,
          'project_not_found',
          `The ${bot} token can’t see the project ${project}.`,
        );
      }

      throw error;
    }),
  ]);

  const level = Math.max(
    repo.permissions?.project_access?.access_level ?? 0,
    repo.permissions?.group_access?.access_level ?? 0,
  );

  if (level >= ACCESS.maintainer) {
    throw new HttpError(
      400,
      'token_is_maintainer',
      `The ${bot} token must not have the Maintainer or Owner role. Give it the ` +
        `${bot === 'editor' ? 'Developer' : 'Reporter'} role.`,
    );
  }

  if (bot === 'editor' && level < ACCESS.developer) {
    throw new HttpError(400, 'token_cannot_write', 'The editor token needs the Developer role.');
  }

  if (bot === 'viewer' && (level >= ACCESS.developer || level < ACCESS.reporter)) {
    throw new HttpError(400, 'token_can_write', 'The viewer token needs the Reporter role.');
  }

  return {
    userId: String(user.id),
    username: user.username,
    expiresAt: self.expires_at ?? null,
    rotatedAt: Date.now(),
    rotateVia: null,
    project: { id: repo.id, path: repo.path_with_namespace, defaultBranch: repo.default_branch },
  };
};

/**
 * Check what an admin sent to connect the service to GitLab, with GitLab.
 * @param {Record<string, any>} body Request body.
 * @returns {Promise<SentConnection>} Connection.
 * @throws {HttpError} If it can’t be used.
 */
const readConnection = async (body) => {
  const url = normalizeInstanceUrl(body.url);
  const project = readRepositoryPath(
    body.project,
    PROJECT_REGEX,
    'The project must be `namespace/name`.',
  );
  const { editor_token: editorToken, viewer_token: viewerToken } = body;

  if (
    typeof editorToken !== 'string' ||
    !editorToken ||
    typeof viewerToken !== 'string' ||
    !viewerToken
  ) {
    throw new HttpError(400, 'invalid_body', 'A token is needed for each role.');
  }

  if (editorToken === viewerToken) {
    throw new HttpError(400, 'same_token', 'The editor and the viewer need a token each.');
  }

  const oauth = readOAuthApplication(body.oauth);
  const [editor, viewer] = await Promise.all([
    checkToken(url, project, 'editor', editorToken),
    checkToken(url, project, 'viewer', viewerToken),
  ]);

  if (editor.userId === viewer.userId) {
    throw new HttpError(400, 'same_token', 'The editor and the viewer need a token each.');
  }

  const { project: projectInfo, ...editorInfo } = editor;
  const { project: _, ...viewerInfo } = viewer;

  return {
    url,
    projectId: projectInfo.id,
    project: projectInfo.path,
    editor: editorInfo,
    viewer: viewerInfo,
    editorToken,
    viewerToken,
    oauth,
  };
};

/**
 * Get the connection’s status for admins, checked with GitLab.
 * @param {Context<AppEnv>} c Hono context.
 * @returns {Promise<Record<string, any>>} Status.
 */
const getStatus = async (c) => {
  const db = c.get('db');
  const info = await getConnectionInfo(db);

  if (!info) {
    return { status: 'not_connected' };
  }

  const summary = {
    url: info.url,
    repository: info.project,
    tokens: {
      editor: { username: info.editor.username, expires_at: info.editor.expiresAt },
      viewer: { username: info.viewer.username, expires_at: info.viewer.expiresAt },
    },
    oauth: !!info.clientId,
  };

  return getConnectionStatus({
    summary,
    /**
     * Get the connection with its tokens.
     * @returns {Promise<GitLabConfig | null>} Connection.
     */
    loadConfig: async () => getConnectionConfig(db, await requireDataKeys(c)),
    /**
     * Check both tokens with GitLab, and whether the editor token can push to the default branch.
     * @param {GitLabConfig} config Connection.
     * @returns {Promise<Record<string, any>>} The default branch, and whether it’s writable.
     */
    check: async (config) => {
      const [editor] = await Promise.all([
        checkToken(config.url, info.project, 'editor', config.editorToken),
        checkToken(config.url, info.project, 'viewer', config.viewerToken),
      ]);
      const branch = editor.project.defaultBranch;
      const response = await sendGitLabRequest(
        config.url,
        `/api/v4/projects/${config.projectId}/repository/branches/${encodeURIComponent(branch)}`,
        { token: config.editorToken },
      );
      /** @type {{ can_push?: boolean } | null} */
      const branchInfo = response.ok ? await response.json() : null;

      return {
        default_branch: branch,
        // The default branch is protected so only Maintainers can push by default, which the
        // editor token can’t
        default_branch_writable: branchInfo ? !!branchInfo.can_push : null,
      };
    },
  });
};

/**
 * Save a connection an admin sent: revoke the tokens handed out so far, make GitLab the site’s
 * provider, forget the rotations the previous tokens were waiting for, and schedule the next one.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {GitProvider} provider GitLab’s adapter.
 * @param {SentConnection} sent Connection, as the admin sent it.
 * @param {string | null} actorId Admin, if one is signed in.
 * @returns {Promise<void>}
 */
const applyConnection = async (c, platform, provider, sent, actorId) => {
  const db = c.get('db');
  const keys = await requireDataKeys(c);
  const previous = await getConnectionConfig(db, keys);
  const { oauth, ...connection } = sent;
  /** @type {GitLabConfig} */
  const config = withOAuthApplication(connection, oauth, previous);

  // The previous provider’s tokens, e.g. GitHub’s, are revoked; GitLab’s previous tokens are the
  // admin’s to revoke on GitLab, as the service is given new ones
  if (c.get('gitProvider').id !== provider.id) {
    try {
      await revokeGitTokensForRequest(c, platform, keys, { everyone: true });
    } catch {
      // Left to the retries
    }
  }

  // The users’ own tokens and the OAuth application belong to the instance they came from
  if (previous && previous.url !== config.url) {
    await leaveInstance(db, keys, provider);
  }

  await saveConnection(db, keys, config, { actorId });
  await setSetting(db, PENDING_ROTATION_SETTING, { roles: [], requestId: null });

  await finishConnection(c, platform, {
    provider,
    clientId: config.clientId,
    clientSecretSetting: GITLAB_SETTINGS.clientSecret,
    jobsAt: await scheduleTokenRotation(
      db,
      Math.min(getRotationDueAt(config.editor), getRotationDueAt(config.viewer)),
    ),
    actorId,
    meta: { url: config.url, repository: config.project },
  });
};

/**
 * Register the GitLab routes.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 * @param {GitProvider} provider GitLab’s adapter.
 * @returns {void}
 */
export const registerGitLabRoutes = (app, platform, provider) =>
  registerConnectionRoutes(app, platform, {
    provider,
    getConnectionInfo,
    readConnection,
    /**
     * Save a connection.
     * @param {Context<AppEnv>} c Hono context.
     * @param {SentConnection} sent Connection.
     * @param {string | null} actorId Admin.
     * @returns {Promise<void>}
     */
    applyConnection: (c, sent, actorId) => applyConnection(c, platform, provider, sent, actorId),
    getStatus,
  });
