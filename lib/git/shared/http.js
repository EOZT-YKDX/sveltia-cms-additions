import { toUtf8 } from '../../core/crypto/encoding.js';
import { ProviderError } from '../../core/git-provider.js';

/**
 * What the providers’ API clients share: how a request is sent, and how an error response is read.
 */

/**
 * How long a request to a provider may take before it’s given up, so a stalled request doesn’t
 * hold up a tenant’s Durable Object, which handles all of the tenant’s requests.
 */
const REQUEST_TIMEOUT = 15 * 1000;

/**
 * Send a request to a provider, as this service: JSON is accepted unless other headers say so, and
 * a JSON or form body comes with its `Content-Type`.
 * @param {string | URL} url URL.
 * @param {object} [options] Options.
 * @param {string} [options.method] Method.
 * @param {RequestRedirect} [options.redirect] How a redirect is handled. Default: followed.
 * @param {Record<string, string>} [options.headers] Headers of the provider, e.g. `Authorization`.
 * @param {any} [options.body] JSON body.
 * @param {Record<string, string>} [options.form] Form body, e.g. for an OAuth token endpoint.
 * @returns {Promise<Response>} Response, whatever its status.
 */
export const sendRequest = (url, { method = 'GET', redirect, headers = {}, body, form } = {}) =>
  fetch(url, {
    method,
    ...(redirect ? { redirect } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'sveltia-cms-additions',
      ...headers,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: body ? JSON.stringify(body) : form && new URLSearchParams(form).toString(),
  });

/**
 * Get the `Authorization` header value of a username and password, or a client ID and secret.
 * @param {string} login Username.
 * @param {string} password Password.
 * @returns {string} Header value.
 */
export const toBasicAuth = (login, password) =>
  `Basic ${toUtf8(`${login}:${password}`).toBase64()}`;

/**
 * Read the message of an error response, which the providers send as `message`, or `error` for an
 * OAuth endpoint.
 * @param {Response} response Response.
 * @returns {Promise<string | undefined>} Message, if there’s one.
 */
export const readErrorMessage = async (response) => {
  /** @type {any} */
  let details;

  try {
    details = await response.json();
  } catch {
    return undefined;
  }

  const message = details?.message ?? details?.error;

  return typeof message === 'string' && message ? message : undefined;
};

/**
 * Describe an error response.
 * @param {string} label Name of the provider, e.g. `GitHub`.
 * @param {number} status Status.
 * @param {string | undefined} message Message the provider sent, if any.
 * @returns {string} Description, e.g. `GitHub responded with 404: Not Found.`.
 */
export const describeErrorResponse = (label, status, message) =>
  `${label} responded with ${status}${message ? `: ${message}` : ''}.`;

/**
 * Create the class of the errors a provider’s API returns, answered with the provider-neutral
 * `provider_error` code.
 * @param {string} name Name of the class, e.g. `GitLabError`.
 * @returns {new (status: number, message: string) => ProviderError} Class, whose constructor takes
 * the status the provider responded with, and a message.
 */
export const createProviderErrorClass = (name) =>
  /**
   * Error returned by the provider.
   */
  class extends ProviderError {
    /**
     * Create an error.
     * @param {number} status Status the provider responded with.
     * @param {string} message Message.
     */
    constructor(status, message) {
      super('provider_error', status, message);
      this.name = name;
    }
  };

/**
 * Read a JSON response of a provider’s API.
 * @template T
 * @param {Response} response Response.
 * @param {object} args Arguments.
 * @param {new (status: number, message: string) => ProviderError} args.ErrorClass Class of the
 * error thrown for an error response.
 * @param {string} args.label Name of the provider, for the error message, e.g. `GitLab`.
 * @returns {Promise<T>} Parsed response, or `null` for an empty one.
 * @throws {ProviderError} If the provider responded with an error.
 */
export const readJsonResponse = async (response, { ErrorClass, label }) => {
  if (!response.ok) {
    throw new ErrorClass(
      response.status,
      describeErrorResponse(label, response.status, await readErrorMessage(response)),
    );
  }

  return response.status === 204 ? /** @type {T} */ (null) : response.json();
};
