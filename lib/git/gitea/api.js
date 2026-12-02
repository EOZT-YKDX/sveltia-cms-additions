import { toUtf8 } from '../../core/crypto/encoding.js';
import { ProviderError } from '../../core/git-provider.js';
import { describeErrorResponse, readErrorMessage } from '../shared/http.js';

/**
 * How long a request to the Git host may take before it’s given up, so a stalled request doesn’t
 * hold up a tenant’s Durable Object, which handles all of the tenant’s requests.
 */
export const GITEA_TIMEOUT = 15 * 1000;

/**
 * Error returned by a Gitea or Forgejo instance.
 */
export class GiteaError extends ProviderError {
  /**
   * Create an error.
   * @param {number} status Status the instance responded with.
   * @param {string} message Message.
   */
  constructor(status, message) {
    super('provider_error', status, message);
    this.name = 'GiteaError';
  }
}

/**
 * Get the `Authorization` header value of a username and password.
 * @param {string} login Username.
 * @param {string} password Password.
 * @returns {string} Header value.
 */
export const toBasicAuth = (login, password) =>
  `Basic ${toUtf8(`${login}:${password}`).toBase64()}`;

/**
 * Send a request to an instance.
 * @param {string} url URL of the instance, e.g. `https://codeberg.org`, without a trailing slash.
 * @param {string} path Path under the instance, e.g. `/api/v1/version`.
 * @param {object} [options] Options.
 * @param {string} [options.method] Method.
 * @param {string} [options.auth] `Authorization` header value.
 * @param {any} [options.body] JSON body.
 * @returns {Promise<Response>} Response, whatever its status.
 */
export const sendGiteaRequest = (url, path, { method = 'GET', auth, body } = {}) =>
  fetch(`${url}${path}`, {
    method,
    // A request that’s refused is answered, not sent on to a page that asks to sign in
    redirect: 'manual',
    signal: AbortSignal.timeout(GITEA_TIMEOUT),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'sveltia-cms-additions',
      ...(auth ? { Authorization: auth } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

/**
 * Send a request to an instance’s API and return the JSON response.
 * @template T
 * @param {string} url URL of the instance.
 * @param {string} path Path under the API, e.g. `/user`.
 * @param {object} [options] Options for {@link sendGiteaRequest}.
 * @param {string} [options.method] Method.
 * @param {string} [options.auth] `Authorization` header value.
 * @param {any} [options.body] JSON body.
 * @returns {Promise<T>} Parsed response, or `null` for an empty one.
 * @throws {GiteaError} If the instance responds with an error.
 */
export const fetchGitea = async (url, path, options) => {
  const response = await sendGiteaRequest(url, `/api/v1${path}`, options);

  if (!response.ok) {
    throw new GiteaError(
      response.status,
      describeErrorResponse('The Git host', response.status, await readErrorMessage(response)),
    );
  }

  return response.status === 204 ? /** @type {T} */ (null) : response.json();
};
