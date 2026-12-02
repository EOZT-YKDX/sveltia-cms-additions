import { getErrorCode, ProviderError } from '../../core/git-provider.js';
import { HttpError } from '../../core/http/errors.js';

/**
 * Signing in through the OAuth application an admin entered for a provider, e.g. GitLab or Gitea.
 * @import { GitProvider, UserTokens } from '../../core/git-provider.js';
 */

/**
 * Get the URL that asks the user to authorize an OAuth application.
 * @param {string} authorizeEndpoint URL of the provider’s authorization endpoint.
 * @param {object} args Arguments.
 * @param {string} args.clientId Application’s client ID.
 * @param {string} args.redirectUri Where the provider sends the user back to.
 * @param {string} args.state State, which comes back with the user.
 * @param {string} args.scope Scopes asked for.
 * @returns {string} URL.
 */
export const buildAuthorizeUrl = (authorizeEndpoint, { clientId, redirectUri, state, scope }) => {
  const url = new URL(authorizeEndpoint);

  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    state,
  }).toString();

  return url.toString();
};

/**
 * Get the error for a sign-in started without an OAuth application.
 * @param {GitProvider} provider Provider.
 * @returns {HttpError} Error.
 */
export const getNotSetUpError = (provider) =>
  new HttpError(
    409,
    getErrorCode(provider, 'provider_not_set_up'),
    `Signing in with ${provider.label} isn’t set up yet.`,
  );

/**
 * Get the error for tokens asked for after the OAuth application was removed. Its 401 makes the
 * service drop the refresh token, which can never be used again.
 * @param {GitProvider} provider Provider.
 * @returns {ProviderError} Error.
 */
export const getNoLongerSetUpError = (provider) =>
  new ProviderError(
    'provider_error',
    401,
    `Signing in with ${provider.label} is no longer set up.`,
  );

/**
 * Read the response of a provider’s OAuth token endpoint.
 * @param {Response} response Response.
 * @param {object} options Options.
 * @param {string} options.label Name of the provider, for the error message, e.g. `GitLab`.
 * @param {number} options.defaultLifetime How long the access token lasts, in seconds, when the
 * response doesn’t say.
 * @returns {Promise<UserTokens>} Tokens.
 * @throws {ProviderError} If the provider refused, with its status.
 */
export const readTokenResponse = async (response, { label, defaultLifetime }) => {
  if (!response.ok) {
    throw new ProviderError(
      'provider_error',
      response.status,
      `${label} refused the authorization with ${response.status}.`,
    );
  }

  const result = await response.json();

  return {
    accessToken: result.access_token,
    expiresAt: new Date(
      Date.now() + (Number(result.expires_in) || defaultLifetime) * 1000,
    ).toISOString(),
    ...(result.refresh_token ? { refreshToken: result.refresh_token } : {}),
  };
};
