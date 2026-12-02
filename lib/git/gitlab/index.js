import { deleteSettings } from '../../core/store/settings.js';
import {
  buildAuthorizeUrl,
  getNoLongerSetUpError,
  getNotSetUpError,
  readTokenResponse,
} from '../shared/oauth.js';
import { getBot, getBotPermissions } from '../shared/roles.js';

import { encodePath, fetchGitLab, GitLabError, sendGitLabRequest } from './api.js';
import { getRotatedExpiry, getRotationDueAt } from './rotation.js';
import { registerGitLabRoutes } from './routes.js';
import {
  getConnectionConfig,
  getConnectionInfo,
  GITLAB_SETTINGS,
  saveRotatedToken,
} from './settings.js';

/**
 * The GitLab adapter. GitLab can’t mint a token limited to a role on request, so the admin gives
 * the service a token per role, e.g. a project access token or a service account’s personal access
 * token: one with the Developer role, which editors and admins get, and one with the Reporter role,
 * for viewers. Everyone with the role shares it, so the service rotates it, with the token itself,
 * whenever someone loses access, and every week. People with a GitLab account can also sign in
 * through an OAuth application.
 * @import { Database, DataKeys } from '../../types.js';
 * @import { GitProvider, IssuedToken, ProviderConnection, UserTokens } from '../../core/git-provider.js';
 * @import { GroupVisibility } from '../../core/git-provider.js';
 * @import { GitLabConfig, StoredTokenInfo } from './settings.js';
 * @see ./rotation.js
 */

/**
 * How long a stored token is handed out before the CMS asks for it again, so the user’s access is
 * checked again before long, and a rotated token is picked up.
 */
export const HANDOUT_LIFETIME = 60 * 60 * 1000;

/**
 * Scopes asked of someone signing in with their own account.
 */
const OAUTH_SCOPES = 'api read_user';

/**
 * A GitLab username.
 */
const LOGIN_REGEX = /^[\w.][\w.-]{0,254}$/;

/**
 * A group path, which may be nested, e.g. `group/sub`.
 */
const GROUP_REGEX = /^[\w.-]+(?:\/[\w.-]+)*$/;

/**
 * The last rotation asked for, per database and token, so a token is never rotated twice at once:
 * the second rotation would use the token the first has just replaced, which GitLab takes as a
 * sign the token leaked, and revokes every token of its family.
 * @type {WeakMap<object, Map<string, Promise<void>>>}
 */
const rotations = new WeakMap();

/**
 * Create the connection to GitLab.
 * @param {GitProvider} provider Provider.
 * @param {Database} db Database, where rotated tokens are saved.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitLabConfig} config Connection.
 * @returns {ProviderConnection} Connection.
 */
const createConnection = (provider, db, keys, config) => {
  // A copy, which a rotation updates
  const current = { ...config };
  const { url } = current;

  /**
   * Get the token of a role.
   * @param {'editor' | 'viewer'} bot Token.
   * @returns {string} Token.
   */
  const getToken = (bot) => (bot === 'editor' ? current.editorToken : current.viewerToken);

  /**
   * Request tokens from the OAuth token endpoint.
   * @param {Record<string, string>} params Grant parameters.
   * @returns {Promise<UserTokens>} Tokens.
   * @throws {ProviderError} If GitLab refuses, with its status; with a 401 if there’s no OAuth
   * application, so a refresh token is dropped.
   */
  const requestOAuthTokens = async (params) => {
    if (!current.clientId || !current.clientSecret) {
      throw getNoLongerSetUpError(provider);
    }

    const response = await sendGitLabRequest(url, '/oauth/token', {
      method: 'POST',
      form: { client_id: current.clientId, client_secret: current.clientSecret, ...params },
    });

    return readTokenResponse(response, { label: 'GitLab', defaultLifetime: 2 * 60 * 60 });
  };

  /**
   * Send a rotation request with a token, to an endpoint.
   * @param {string} token Token.
   * @param {'personal' | 'project'} via Endpoint.
   * @param {object} [options] Options.
   * @param {boolean} [options.withExpiry] Whether to ask for the expiry of a rotated token, which an
   * instance whose admin set a shorter maximum lifetime refuses.
   * @returns {Promise<Response>} Response.
   */
  const sendRotation = (token, via, { withExpiry = true } = {}) =>
    sendGitLabRequest(
      url,
      via === 'personal'
        ? '/api/v4/personal_access_tokens/self/rotate'
        : `/api/v4/projects/${current.projectId}/access_tokens/self/rotate`,
      { method: 'POST', token, body: withExpiry ? { expires_at: getRotatedExpiry() } : {} },
    );

  /**
   * Rotate a token with itself, and save the new one before anything else.
   * @param {'editor' | 'viewer'} bot Token.
   * @returns {Promise<void>}
   * @throws {GitLabError} If GitLab refuses.
   */
  const rotate = async (bot) => {
    // The token as last saved, which another connection may have rotated since this one was made:
    // rotating with a replaced token would make GitLab revoke the whole family
    const latest = await getConnectionConfig(db, keys);

    if (!latest) {
      throw new GitLabError(0, 'The connection to GitLab is gone.');
    }

    current[bot] = latest[bot];
    current.editorToken = latest.editorToken;
    current.viewerToken = latest.viewerToken;

    const info = current[bot];
    const token = getToken(bot);
    /** @type {'personal' | 'project'} */
    let via = info.rotateVia ?? 'personal';
    let response = await sendRotation(token, via);

    // A project access token may only rotate itself with the project’s endpoint
    if (!info.rotateVia && [403, 404].includes(response.status)) {
      via = 'project';
      response = await sendRotation(token, via);
    }

    // An instance may limit how long a token lasts, which is then left to it
    if (response.status === 400) {
      response = await sendRotation(token, via, { withExpiry: false });
    }

    if (!response.ok) {
      throw new GitLabError(response.status, `GitLab refused to rotate the ${bot} token.`);
    }

    /** @type {{ token: string, expires_at?: string | null }} */
    const rotated = await response.json();
    /** @type {StoredTokenInfo} */
    const tokenInfo = {
      ...info,
      expiresAt: rotated.expires_at ?? null,
      rotatedAt: Date.now(),
      rotateVia: via,
    };

    // An admin may have replaced the tokens meanwhile, whose new one stays: the rotated old one is
    // theirs to revoke on GitLab, with the rest of its family
    const stored = await getConnectionConfig(db, keys);

    if (stored?.[bot === 'editor' ? 'editorToken' : 'viewerToken'] !== token) {
      return;
    }

    await saveRotatedToken(db, keys, bot, rotated.token, tokenInfo);
    current[bot] = tokenInfo;

    if (bot === 'editor') {
      current.editorToken = rotated.token;
    } else {
      current.viewerToken = rotated.token;
    }
  };

  /**
   * Rotate a token once the rotations of it already asked for are done, so no two run at once. A
   * rotation asked for meanwhile isn’t skipped, as the token it would replace may have been handed
   * to someone who lost access since the previous one started.
   * @param {'editor' | 'viewer'} bot Token.
   * @returns {Promise<void>}
   */
  const rotateOnce = (bot) => {
    let queues = rotations.get(db);

    if (!queues) {
      queues = new Map();
      rotations.set(db, queues);
    }

    const previous = queues.get(bot) ?? Promise.resolve();
    const promise = previous.catch(() => undefined).then(() => rotate(bot));

    queues.set(bot, promise);

    return promise;
  };

  /**
   * Look a user up by username.
   * @param {string} login Username.
   * @returns {Promise<{ id: string, login: string } | null>} User.
   */
  const findUser = async (login) => {
    /** @type {{ id: number, username: string }[]} */
    const users = await fetchGitLab(url, `/users?username=${encodeURIComponent(login)}`, {
      token: current.editorToken,
    });
    const user = users.find(({ username }) => username.toLowerCase() === login.toLowerCase());

    return user ? { id: String(user.id), login: user.username } : null;
  };

  return {
    repository: current.project,
    getPermissions: getBotPermissions,
    /**
     * Get the stored token of a role, handed out for a while.
     * @param {string} role Role.
     * @returns {Promise<IssuedToken>} Token.
     */
    issueToken: async (role) => {
      const bot = getBot(role);
      const { expiresAt } = current[bot];

      return {
        token: getToken(bot),
        expiresAt: new Date(
          Math.min(Date.now() + HANDOUT_LIFETIME, expiresAt ? Date.parse(expiresAt) : Infinity),
        ).toISOString(),
        repository: current.project,
        permissions: getBotPermissions(role),
      };
    },
    /**
     * Rotate the tokens of some roles.
     * @param {string[]} roles Roles.
     * @returns {Promise<void>}
     */
    rotateTokens: async (roles) => {
      const bots = [...new Set(roles.map(getBot))];

      // One after the other, so a failure leaves the other rotated and saved
      // eslint-disable-next-line no-restricted-syntax
      for (const bot of bots) {
        // eslint-disable-next-line no-await-in-loop
        await rotateOnce(bot);
      }
    },
    /**
     * Rotate the tokens due on the schedule.
     * @returns {Promise<void>}
     */
    rotateDueTokens: async () => {
      // eslint-disable-next-line no-restricted-syntax
      for (const bot of /** @type {const} */ (['editor', 'viewer'])) {
        if (getRotationDueAt(current[bot]) <= Date.now()) {
          // eslint-disable-next-line no-await-in-loop
          await rotateOnce(bot);
        }
      }
    },
    /**
     * Get when the next token is due to be rotated on the schedule.
     * @returns {number} Time.
     */
    getNextRotationAt: () =>
      Math.min(getRotationDueAt(current.editor), getRotationDueAt(current.viewer)),
    findUser,
    /**
     * Check whether someone belongs to a group, or any group above it, as the editor token sees
     * it.
     * @param {string} group Group path.
     * @param {string} login Username.
     * @returns {Promise<boolean | null>} Result, or `null` if GitLab couldn’t tell.
     */
    isGroupMember: async (group, login) => {
      try {
        const user = await findUser(login);

        if (!user) {
          return false;
        }

        const response = await sendGitLabRequest(
          url,
          `/api/v4/groups/${encodePath(group)}/members/all/${user.id}`,
          { token: current.editorToken },
        );

        if (response.ok) {
          return true;
        }

        return response.status === 404 ? false : null;
      } catch {
        return null;
      }
    },
    /**
     * Check whether the editor token can see who belongs to a group. A project access token’s bot
     * belongs to the project only, so GitLab doesn’t let it see the members of a private group the
     * project is in.
     * @param {string} group Group path.
     * @returns {Promise<GroupVisibility | null>} Result, or `null` if GitLab couldn’t tell.
     */
    getGroupVisibility: async (group) => {
      try {
        const response = await sendGitLabRequest(
          url,
          `/api/v4/groups/${encodePath(group)}/members?per_page=1`,
          { token: current.editorToken },
        );

        if (response.ok) {
          return 'all';
        }

        return [403, 404].includes(response.status) ? 'none' : null;
      } catch {
        return null;
      }
    },
    signIn: {
      /**
       * Get the URL that asks the user to authorize the OAuth application.
       * @param {{ redirectUri: string, state: string }} args Arguments.
       * @returns {string} URL.
       * @throws {HttpError} If there’s no OAuth application.
       */
      getAuthorizeUrl: ({ redirectUri, state }) => {
        if (!current.clientId) {
          throw getNotSetUpError(provider);
        }

        return buildAuthorizeUrl(`${url}/oauth/authorize`, {
          clientId: current.clientId,
          redirectUri,
          state,
          scope: OAUTH_SCOPES,
        });
      },
      /**
       * Exchange the code GitLab sent back for the user’s tokens.
       * @param {{ code: string, redirectUri: string }} args Arguments.
       * @returns {Promise<UserTokens>} Tokens.
       */
      exchangeCode: ({ code, redirectUri }) =>
        requestOAuthTokens({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
      /**
       * Get the user a token belongs to.
       * @param {string} accessToken Access token.
       * @returns {Promise<{ id: string, login: string, name: string | null }>} User.
       */
      getUser: async (accessToken) => {
        /** @type {{ id: number, username: string, name?: string }} */
        const user = await fetchGitLab(url, '/user', { bearer: accessToken });

        return { id: String(user.id), login: user.username, name: user.name || null };
      },
      /**
       * Get new tokens.
       * @param {string} refreshToken Refresh token.
       * @returns {Promise<UserTokens>} Tokens.
       */
      refreshTokens: (refreshToken) =>
        requestOAuthTokens({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      /**
       * Revoke the user’s authorization, with one of their tokens.
       * @param {string} accessToken Access token.
       * @returns {Promise<boolean>} Whether it’s revoked.
       */
      revokeGrant: async (accessToken) => {
        if (!current.clientId || !current.clientSecret) {
          return false;
        }

        const response = await sendGitLabRequest(url, '/oauth/revoke', {
          method: 'POST',
          form: {
            client_id: current.clientId,
            client_secret: current.clientSecret,
            token: accessToken,
          },
        }).catch(() => null);

        return !!response?.ok;
      },
    },
  };
};

/** @type {GitProvider} */
export const gitlab = {
  id: 'gitlab',
  label: 'GitLab',
  tokenModel: 'stored',
  /**
   * Check whether a string can be a GitLab username.
   * @param {string} login String.
   * @returns {boolean} Result.
   */
  isValidLogin: (login) => LOGIN_REGEX.test(login),
  groupRule: {
    type: 'gitlab_group',
    label: 'group',
    /**
     * Check whether a string can be a group path.
     * @param {string} group String.
     * @returns {boolean} Result.
     */
    isValidName: (group) => GROUP_REGEX.test(group),
    /**
     * Normalize a group path, which GitLab treats as case-insensitive.
     * @param {string} group Group.
     * @returns {string} Path.
     */
    normalize: (group) => group.toLowerCase(),
    /**
     * Check whether the service can see who belongs to a group: one the project is in, at any
     * level, whose members the editor token can list.
     * @param {string} group Group.
     * @param {string | null} repository Project path.
     * @returns {boolean} Result.
     */
    isConnected: (group, repository) =>
      !!repository?.toLowerCase().startsWith(`${group.toLowerCase()}/`),
  },
  /**
   * Get the project.
   * @param {Database} db Database.
   * @returns {Promise<string | null>} Project path.
   */
  getRepository: async (db) => (await getConnectionInfo(db))?.project ?? null,
  /**
   * Check whether people can sign in with GitLab, which takes an OAuth application.
   * @param {Database} db Database.
   * @returns {Promise<boolean>} Result.
   */
  canSignIn: async (db) => !!(await getConnectionInfo(db))?.clientId,
  /**
   * Get the connection, for the setup wizard.
   * @param {Database} db Database.
   * @returns {Promise<Record<string, any>>} Status.
   */
  getSetupStatus: async (db) => {
    const info = await getConnectionInfo(db);

    return {
      gitlab: info
        ? {
            url: info.url,
            repository: info.project,
            tokens: { editor: info.editor.username, viewer: info.viewer.username },
            oauth: !!info.clientId,
          }
        : null,
    };
  },
  /**
   * Get the connection, if it’s set up and its secrets can be decrypted.
   * @param {Database} db Database.
   * @param {DataKeys} keys Keys derived from the data key.
   * @returns {Promise<ProviderConnection | null>} Connection.
   */
  connect: async (db, keys) => {
    const config = await getConnectionConfig(db, keys);

    return config ? createConnection(gitlab, db, keys, config) : null;
  },
  /**
   * Stored tokens are rotated rather than revoked; see `stored-tokens.js`.
   * @returns {Promise<boolean>} `false`.
   */
  revokeToken: async () => false,
  /**
   * Forget the connection, whose tokens can’t be used once they can’t be decrypted.
   * @param {Database} db Database.
   * @returns {Promise<void>}
   */
  forgetConnection: (db) => deleteSettings(db, Object.values(GITLAB_SETTINGS)),
  /**
   * Register the routes that set up and manage the connection.
   * @param {import('hono').Hono<import('../../types.js').AppEnv>} app App.
   * @param {import('../../types.js').Platform} platform Platform services.
   * @returns {void}
   */
  registerRoutes: (app, platform) => registerGitLabRoutes(app, platform, gitlab),
};
