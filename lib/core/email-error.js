/**
 * Why an email couldn’t be sent, whatever sent it, the platform or an email provider’s API: `sender_not_verified` when the sender’s
 * domain isn’t set up to send from, e.g. not onboarded to Cloudflare Email Service,
 * `recipient_not_allowed` when the platform won’t send to the recipient, e.g. one that isn’t a
 * verified address on the Workers Free plan, `recipient_suppressed` when the recipient bounced or
 * complained before, `rate_limited` for too many emails, e.g. over the account’s daily limit,
 * `api_key_rejected` when an email provider doesn’t take the API key an admin saved, and
 * `send_failed` for anything else.
 * @typedef {'sender_not_verified' | 'recipient_not_allowed' | 'recipient_suppressed' |
 * 'rate_limited' | 'api_key_rejected' | 'send_failed'} EmailErrorCode
 */

/**
 * An email that couldn’t be sent.
 */
export class EmailError extends Error {
  /**
   * Create an error.
   * @param {EmailErrorCode} code Code.
   * @param {string} message Message, e.g. the platform’s own.
   */
  constructor(code, message) {
    super(message);
    this.name = 'EmailError';
    /** @type {EmailErrorCode} */
    this.code = code;
  }
}
