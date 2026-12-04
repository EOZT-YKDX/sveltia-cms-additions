import { EmailError } from '../email-error.js';

/**
 * Sending email through a provider’s HTTP API, which works on any platform that can make requests,
 * with the provider’s API key an admin has saved.
 * @import { EmailErrorCode } from '../email-error.js';
 * @import { OutgoingEmail } from '../../types.js';
 */

/**
 * A provider’s answer to a request that failed, as far as it can be read.
 * @typedef {object} ProviderFailure
 * @property {number} status HTTP status.
 * @property {Record<string, any>} body JSON body, or an empty object if there is none.
 */

/**
 * An email provider with an HTTP API.
 * @typedef {object} HttpEmailProvider
 * @property {string} label Name, e.g. `Resend`.
 * @property {(apiKey: string, email: OutgoingEmail) => Request} createRequest Create the request
 * that sends an email.
 * @property {(failure: ProviderFailure) => EmailErrorCode} getErrorCode Get what a failure means
 * to the core.
 * @property {string} messageField Field of an error’s JSON body with the provider’s own message,
 * e.g. `message`.
 */

/**
 * Format the sender for a provider’s `from` field: the address alone, or with the name in quotes.
 * The sender’s validation leaves no line breaks or other control characters in the name, and the
 * quotes and backslashes in it are escaped.
 * @param {OutgoingEmail['from']} from Sender.
 * @returns {string} Sender, e.g. `"Example CMS" <cms@example.com>`.
 */
export const formatSender = ({ address, name }) =>
  name ? `${JSON.stringify(name)} <${address}>` : address;

/**
 * Send an email through a provider’s HTTP API.
 * @param {HttpEmailProvider} provider Provider.
 * @param {string} apiKey API key.
 * @param {OutgoingEmail} email Email.
 * @returns {Promise<void>}
 * @throws {EmailError} If it couldn’t be sent, including when the provider can’t be reached.
 */
export const sendThroughProvider = async (provider, apiKey, email) => {
  /** @type {Response} */
  let response;

  try {
    response = await fetch(provider.createRequest(apiKey, email));
  } catch (error) {
    throw new EmailError('send_failed', `${provider.label} could not be reached: ${error}`);
  }

  if (response.ok) {
    return;
  }

  /** @type {Record<string, any>} */
  let body = {};

  try {
    const json = await response.json();

    if (json && typeof json === 'object') {
      body = json;
    }
  } catch {
    // Not JSON, e.g. an error page in front of the API
  }

  const failure = { status: response.status, body };

  const message = body[provider.messageField];

  throw new EmailError(
    provider.getErrorCode(failure),
    typeof message === 'string' && message
      ? message
      : `${provider.label} answered ${response.status}.`,
  );
};
