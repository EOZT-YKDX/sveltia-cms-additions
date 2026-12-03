import { verifyAdminSecret } from '../../core/admin-secret.js';
import { logAudit } from '../../core/audit.js';
import { requireSession } from '../../core/auth/session.js';
import { setGitProvider } from '../../core/git-provider.js';
import { readJson } from '../../core/http/body.js';
import { HttpError } from '../../core/http/errors.js';
import { deleteSettings } from '../../core/store/settings.js';

/**
 * What the providers whose connection an admin enters, i.e. GitLab, Gitea and Forgejo, share: the
 * instance URL, the OAuth application, the connection’s status and the routes that set it up.
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Database, Platform } from '../../types.js';
 * @import { GitProvider } from '../../core/git-provider.js';
 */

/**
 * An OAuth application as an admin sent it: `undefined` keeps the current one, `null` removes it.
 * @typedef {{ clientId: string, clientSecret: string } | null | undefined} SentOAuthApplication
 */

/**
 * Normalize the URL of an instance an admin entered: HTTPS only, without a query, a hash or a
 * trailing slash. A path is kept, for an instance served under one.
 * @param {unknown} value Value.
 * @param {object} options Options.
 * @param {string} options.label What the URL is of, for the error message, e.g. `GitLab`.
 * @param {string} [options.defaultUrl] URL used when none is given, e.g. GitLab.com’s.
 * @returns {string} URL.
 * @throws {HttpError} If it’s not a valid HTTPS URL.
 */
export const normalizeInstanceUrl = (value, { label, defaultUrl }) => {
  if (defaultUrl && (value === undefined || value === '')) {
    return defaultUrl;
  }

  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;

  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new HttpError(400, 'invalid_url', `The URL of ${label} must start with \`https://\`.`);
  }

  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
};

/**
 * A repository, as `owner/name`.
 */
export const REPOSITORY_REGEX = /^([\w.-]+)\/([\w.-]+)$/;

/**
 * Check that a path names a repository or a project, with no `.` or `..` part.
 * @param {unknown} value Value.
 * @param {RegExp} regex What the path looks like, e.g. `owner/name`.
 * @param {string} message Error message.
 * @returns {string} Path.
 * @throws {HttpError} If it doesn’t.
 */
export const readRepositoryPath = (value, regex, message) => {
  if (
    typeof value !== 'string' ||
    !regex.test(value) ||
    value.split('/').some((part) => /^\.+$/.test(part))
  ) {
    throw new HttpError(400, 'invalid_repository', message);
  }

  return value;
};

/**
 * Read the OAuth application an admin sent.
 * @param {any} oauth `oauth` of the request body: an object with `client_id` and `client_secret`,
 * `null` to remove the application, or `undefined` to keep it.
 * @returns {SentOAuthApplication} Application.
 * @throws {HttpError} If it’s incomplete.
 */
export const readOAuthApplication = (oauth) => {
  if (oauth == null) {
    return oauth;
  }

  if (
    typeof oauth.client_id !== 'string' ||
    !oauth.client_id ||
    typeof oauth.client_secret !== 'string' ||
    !oauth.client_secret
  ) {
    throw new HttpError(400, 'invalid_body', 'The OAuth application needs an ID and a secret.');
  }

  return { clientId: oauth.client_id, clientSecret: oauth.client_secret };
};

/**
 * Add the OAuth application to a connection an admin sent. The current one stays unless it’s
 * replaced, or removed with `null`, as an admin can’t read its secret back to send it again. It
 * doesn’t follow the connection to another instance, whose admin would get its secret.
 * @template {{ url: string }} T
 * @param {T} connection Connection, without its OAuth application.
 * @param {SentOAuthApplication} oauth Application, as the admin sent it.
 * @param {{ url: string, clientId: string | null, clientSecret: string | null } | null}
 * previous Current connection, if there is one.
 * @returns {T & { clientId: string | null, clientSecret: string | null }} Connection.
 */
export const withOAuthApplication = (connection, oauth, previous) =>
  oauth === undefined && previous && previous.url === connection.url
    ? { ...connection, clientId: previous.clientId, clientSecret: previous.clientSecret }
    : {
        ...connection,
        clientId: oauth?.clientId ?? null,
        clientSecret: oauth?.clientSecret ?? null,
      };

/**
 * Finish saving a connection: forget a removed OAuth application’s secret, make the provider the
 * site’s, wake the jobs up when the provider’s next one is due, and log it.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {object} args Arguments.
 * @param {GitProvider} args.provider Provider.
 * @param {string | null} args.clientId OAuth application of the connection, if any.
 * @param {string} args.clientSecretSetting Setting key of the application’s secret.
 * @param {number | null} args.jobsAt When the jobs are next due, as scheduled by the provider.
 * @param {string | null} args.actorId Admin, if one is signed in.
 * @param {Record<string, any>} args.meta What the audit log records, e.g. the instance URL.
 * @returns {Promise<void>}
 */
export const finishConnection = async (
  c,
  platform,
  { provider, clientId, clientSecretSetting, jobsAt, actorId, meta },
) => {
  const db = c.get('db');

  if (!clientId) {
    await deleteSettings(db, [clientSecretSetting]);
  }

  await setGitProvider(db, provider.id);

  if (jobsAt !== null) {
    await platform.scheduler.wakeAt(c.env, jobsAt);
  }

  await logAudit(db, { action: `${provider.id}.connect`, actorId, meta });
};

/**
 * Get a connection’s status for admins, checked with the provider.
 * @template {Record<string, any>} Config
 * @param {object} args Arguments.
 * @param {Record<string, any>} args.summary What admins see of the connection without its secrets.
 * @param {() => Promise<Config | null>} args.loadConfig Get the connection with its secrets, or
 * `null` if they can’t be decrypted.
 * @param {(config: Config) => Promise<Record<string, any>>} args.check Check the connection with
 * the provider, returning what to add to the status. It throws an `HttpError` if the credentials
 * are refused, and a `ProviderError` if the provider can’t be reached.
 * @returns {Promise<Record<string, any>>} Status.
 */
export const getConnectionStatus = async ({ summary, loadConfig, check }) => {
  const config = await loadConfig();

  if (!config) {
    return { status: 'credentials_missing', ...summary };
  }

  try {
    return { status: 'ok', ...summary, ...(await check(config)) };
  } catch (error) {
    // A refusal is the admin’s to fix; anything else, e.g. an outage, isn’t
    if (error instanceof HttpError && !('providerStatus' in error)) {
      return { status: 'credentials_rejected', reason: error.code, ...summary };
    }

    return { status: 'unreachable', ...summary };
  }
};

/**
 * Register the routes that connect the service to a provider and show the connection to admins,
 * `/v1/setup/{id}` and `/v1/settings/{id}`. They’re registered before the core’s, so the core’s
 * `/v1/settings/*` middleware doesn’t run on top of their own.
 * @template Sent
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 * @param {object} args Arguments.
 * @param {GitProvider} args.provider Provider.
 * @param {(db: Database) => Promise<unknown>} args.getConnectionInfo Get the connection, if any.
 * @param {(body: Record<string, any>) => Promise<Sent>} args.readConnection Check what an admin
 * sent, with the provider.
 * @param {(c: Context<AppEnv>, sent: Sent, actorId: string | null) => Promise<void>}
 * args.applyConnection Save it.
 * @param {(c: Context<AppEnv>) => Promise<Record<string, any>>} args.getStatus Get the
 * connection’s status.
 */
export const registerConnectionRoutes = (
  app,
  platform,
  { provider, getConnectionInfo, readConnection, applyConnection, getStatus },
) => {
  const { id, label } = provider;
  const requireAdmin = requireSession(platform, { role: 'admin' });

  // Connect the service with the admin secret, from the setup wizard
  app.post(`/v1/setup/${id}`, async (c) => {
    await verifyAdminSecret(c, platform);

    const body = await readJson(c);

    if ((await getConnectionInfo(c.get('db'))) && body.replace !== true) {
      throw new HttpError(
        409,
        'provider_connection_exists',
        `The service is already connected to ${label}. Send \`replace: true\` to connect it again.`,
      );
    }

    await applyConnection(c, await readConnection(body), null);

    return c.json(await getStatus(c));
  });

  // The connection, checked with the provider
  app.get(`/v1/settings/${id}`, requireAdmin, async (c) => c.json(await getStatus(c)));

  // Replace the connection, e.g. with new credentials
  app.put(`/v1/settings/${id}`, requireAdmin, async (c) => {
    const sent = await readConnection(await readJson(c));

    await applyConnection(c, sent, c.get('user').id);

    return c.json(await getStatus(c));
  });
};
