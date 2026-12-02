import { EmailError } from '../../core/email.js';

/**
 * Sending email through Cloudflare Email Service, with a `send_email` binding named `EMAIL` in
 * `wrangler.jsonc`. The sender’s domain has to be onboarded to Email Sending, and on the Workers
 * Free plan only verified destination addresses receive mail.
 * @import { Mailer } from '../../types.js';
 * @import { EmailErrorCode } from '../../core/email.js';
 */

/**
 * Name of the binding.
 */
export const EMAIL_BINDING = 'EMAIL';

/**
 * Email Service’s error codes, and what they mean to the core. Any other is `send_failed`.
 * @type {Record<string, EmailErrorCode>}
 */
const ERROR_CODES = {
  E_SENDER_NOT_VERIFIED: 'sender_not_verified',
  E_SENDER_DOMAIN_NOT_AVAILABLE: 'sender_not_verified',
  E_RECIPIENT_NOT_ALLOWED: 'recipient_not_allowed',
  E_RECIPIENT_PLAN_RESTRICTED: 'recipient_not_allowed',
  E_RECIPIENT_SUPPRESSED: 'recipient_suppressed',
  E_DAILY_LIMIT_EXCEEDED: 'rate_limited',
  E_RATE_LIMIT_EXCEEDED: 'rate_limited',
};

/**
 * The mailer, which sends through the binding.
 * @type {Mailer}
 */
export const mailer = {
  /**
   * Check that the binding is configured.
   * @param {Record<string, any>} env Bindings.
   * @returns {boolean} Result.
   */
  isAvailable: (env) => typeof env[EMAIL_BINDING]?.send === 'function',
  /**
   * Send an email.
   * @param {Record<string, any>} env Bindings.
   * @param {import('../../types.js').OutgoingEmail} email Email.
   * @returns {Promise<void>}
   * @throws {EmailError} If it couldn’t be sent.
   */
  send: async (env, { from, to, subject, text }) => {
    try {
      await env[EMAIL_BINDING].send({
        // The binding takes a bare address, or an address with a name
        from: from.name ? { email: from.address, name: from.name } : from.address,
        to,
        subject,
        text,
      });
    } catch (error) {
      const { code, message } = /** @type {{ code?: unknown, message?: string }} */ (error ?? {});

      throw new EmailError(
        (typeof code === 'string' && ERROR_CODES[code]) || 'send_failed',
        String(message ?? error),
      );
    }
  },
};
