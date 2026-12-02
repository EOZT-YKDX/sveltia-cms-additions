import { ProviderError } from '../../core/git-provider.js';
import { describeErrorResponse, readErrorMessage } from '../shared/http.js';

/**
 * How long a request to GitLab may take before it’s given up, so a stalled request doesn’t hold up
 * a tenant’s Durable Object, which handles all of the tenant’s requests.
 */
export const GITLAB_TIMEOUT = 15 * 1000;

/**
 * Error returned by GitLab.
 */
export class GitLabError extends ProviderError {
  /**
   * Create an error.
   * @param {number} status Status GitLab responded with.
   * @param {string} message Message.
   */
  constructor(status, message) {
    super('provider_error', status, message);
    this.name = 'GitLabError';
  }
}

/**
 * Send a request to a GitLab instance.
 * @param {string} url URL of the instance, e.g. `https://gitlab.com`, without a trailing slash.
 * @param {string} path Path under the instance, e.g. `/api/v4/user`.
 * @param {object} [options] Options.
 * @param {string} [options.method] Method.
 * @param {string} [options.token] Access token, sent in the `PRIVATE-TOKEN` header.
 * @param {string} [options.bearer] OAuth access token, sent in the `Authorization` header.
 * @param {any} [options.body] JSON body.
 * @param {Record<string, string>} [options.form] Form body, e.g. for the OAuth token endpoint.
 * @returns {Promise<Response>} Response, whatever its status.
 */
export const sendGitLabRequest = (url, path, { method = 'GET', token, bearer, body, form } = {}) =>
  fetch(`${url}${path}`, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(GITLAB_TIMEOUT),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'sveltia-cms-additions',
      ...(token ? { 'PRIVATE-TOKEN': token } : {}),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: body ? JSON.stringify(body) : form && new URLSearchParams(form).toString(),
  });

/**
 * Send a request to an instance’s REST API and return the JSON response.
 * @template T
 * @param {string} url URL of the instance.
 * @param {string} path Path under the API, e.g. `/user`.
 * @param {object} [options] Options for {@link sendGitLabRequest}.
 * @param {string} [options.method] Method.
 * @param {string} [options.token] Access token.
 * @param {string} [options.bearer] OAuth access token.
 * @param {any} [options.body] JSON body.
 * @returns {Promise<T>} Parsed response, or `null` for an empty one.
 * @throws {GitLabError} If GitLab responds with an error.
 */
export const fetchGitLab = async (url, path, options) => {
  const response = await sendGitLabRequest(url, `/api/v4${path}`, options);

  if (!response.ok) {
    throw new GitLabError(
      response.status,
      describeErrorResponse('GitLab', response.status, await readErrorMessage(response)),
    );
  }

  return response.status === 204 ? /** @type {T} */ (null) : response.json();
};

/**
 * Encode a project or group path for the API, where its slashes are encoded too.
 * @param {string} path Path.
 * @returns {string} Encoded path.
 */
export const encodePath = (path) => encodeURIComponent(path);
