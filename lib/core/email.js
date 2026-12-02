import { validateEmail } from './auth/users.js';
import { HttpError } from './http/errors.js';
import { getSetting, setSetting } from './settings.js';

/**
 * Sending email through the platform’s mailer, from the sender an admin has set. Nothing is sent
 * until both are there.
 * @import { Database, Mailer, Platform } from '../types.js';
 */

/**
 * Setting key of the sender.
 */
export const EMAIL_SENDER_SETTING = 'email_sender';

/**
 * Longest sender name.
 */
const MAX_SENDER_NAME_LENGTH = 100;

/**
 * Why an email couldn’t be sent, whatever the platform: `sender_not_verified` when the sender’s
 * domain isn’t set up to send from, e.g. not onboarded to Cloudflare Email Service,
 * `recipient_not_allowed` when the platform won’t send to the recipient, e.g. one that isn’t a
 * verified address on the Workers Free plan, `recipient_suppressed` when the recipient bounced or
 * complained before, `rate_limited` for too many emails, e.g. over the account’s daily limit, and
 * `send_failed` for anything else.
 * @typedef {'sender_not_verified' | 'recipient_not_allowed' | 'recipient_suppressed' |
 * 'rate_limited' | 'send_failed'} EmailErrorCode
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

/**
 * The address emails come from.
 * @typedef {object} EmailSender
 * @property {string} address Address, on a domain the platform can send from.
 * @property {string} name Display name, or an empty string for none.
 */

/**
 * Get the sender.
 * @param {Database} db Database.
 * @returns {Promise<EmailSender | null>} Sender, if an admin has set one.
 */
export const getEmailSender = async (db) => (await getSetting(db, EMAIL_SENDER_SETTING)) ?? null;

/**
 * Check the sender sent by an admin.
 * @param {unknown} value Value: `{ address, name }`, or `null` for none.
 * @returns {EmailSender | null} Sender.
 * @throws {HttpError} If it’s invalid.
 */
export const validateEmailSender = (value) => {
  if (value === null) {
    return null;
  }

  const { address, name = '' } = /** @type {any} */ (value ?? {});

  if (typeof address !== 'string' || !address) {
    throw new HttpError(400, 'invalid_email_sender', '`email_sender.address` is required.');
  }

  if (
    typeof name !== 'string' ||
    name.length > MAX_SENDER_NAME_LENGTH ||
    // A header value, so no line breaks or other control characters
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(name)
  ) {
    throw new HttpError(
      400,
      'invalid_email_sender',
      `\`email_sender.name\` must be a single line of up to ${MAX_SENDER_NAME_LENGTH} characters.`,
    );
  }

  return {
    address: /** @type {string} */ (validateEmail(address)),
    name: name.trim(),
  };
};

/**
 * Set the sender.
 * @param {Database} db Database.
 * @param {EmailSender | null} sender Sender, or `null` for none.
 * @param {object} options Options.
 * @param {string} options.actorId ID of the admin making the change.
 * @returns {Promise<void>}
 */
export const setEmailSender = async (db, sender, { actorId }) => {
  await setSetting(db, EMAIL_SENDER_SETTING, sender, { actorId });
};

/**
 * Setting key of the CMS pages a link sent by email may lead to, one per origin, each recorded when
 * an admin saves the settings from it.
 */
export const CMS_PAGES_SETTING = 'cms_pages';

/**
 * Most CMS pages kept, which is far more origins than a site uses, e.g. production and localhost.
 */
const MAX_CMS_PAGES = 20;

/**
 * Get the CMS pages a link sent by email may lead to.
 * @param {Database} db Database.
 * @returns {Promise<string[]>} Pages, each an origin and a path, e.g.
 * `https://example.com/admin/`.
 */
export const getCmsPages = async (db) => (await getSetting(db, CMS_PAGES_SETTING)) ?? [];

/**
 * Check the CMS page an admin is saving the settings from, as the CMS sends it.
 * @param {unknown} value Value: the page’s URL.
 * @param {string | undefined} origin Origin of the request, which the page has to be on, so only a
 * page the admin is on can be recorded.
 * @returns {string} Page: its origin and path, without the query or fragment.
 * @throws {HttpError} If it’s invalid, or on another origin.
 */
export const validateCmsPage = (value, origin) => {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined;

  // The origin a browser sends is always HTTP(S), so that’s what the page’s has to be too
  if (!url || url.origin !== origin) {
    throw new HttpError(400, 'invalid_cms_page', '`cms_page` must be the URL of the CMS page.');
  }

  return `${url.origin}${url.pathname}`;
};

/**
 * Record a CMS page a link sent by email may lead to, in place of the one recorded before on the
 * same origin.
 * @param {Database} db Database.
 * @param {string} page Page, as {@link validateCmsPage} returned it.
 * @param {object} options Options.
 * @param {string} options.actorId ID of the admin making the change.
 * @returns {Promise<string[] | null>} Pages, or `null` if it was recorded already.
 */
export const recordCmsPage = async (db, page, { actorId }) => {
  const pages = await getCmsPages(db);

  if (pages.includes(page)) {
    return null;
  }

  const { origin } = new URL(page);

  const updated = [...pages.filter((other) => new URL(other).origin !== origin), page].slice(
    -MAX_CMS_PAGES,
  );

  await setSetting(db, CMS_PAGES_SETTING, updated, { actorId });

  return updated;
};

/**
 * Check whether a link sent by email may lead to a URL: a recorded CMS page, without a fragment,
 * whatever the query, which the CMS uses to tell the link apart.
 * @param {string[]} pages Pages, as {@link getCmsPages} returned them.
 * @param {string} url URL.
 * @returns {boolean} Result.
 */
export const isCmsPage = (pages, url) => {
  const { origin, pathname, hash } = new URL(url);

  return !hash && pages.includes(`${origin}${pathname}`);
};

/**
 * Check whether a link sent by email may lead to a CMS page on an origin.
 * @param {string[]} pages Pages, as {@link getCmsPages} returned them.
 * @param {string} origin Origin, e.g. `https://example.com`.
 * @returns {boolean} Result.
 */
export const hasCmsPageOn = (pages, origin) =>
  pages.some((page) => new URL(page).origin === origin);

/**
 * Get what sending email needs: the platform’s mailer, able to send, and a sender.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @param {object} [options] Options.
 * @param {EmailSender | null} [options.sender] Sender to check instead of the stored one, e.g. one
 * an admin is setting in the same request, or `null` for none. Left `undefined`, the stored one.
 * @returns {Promise<{ mailer: Mailer, sender: EmailSender } | null>} Mailer and sender, or `null`
 * if email can’t be sent.
 */
export const getEmailTransport = async (db, platform, env, { sender: override } = {}) => {
  const { mailer } = platform;

  if (!mailer?.isAvailable(env)) {
    return null;
  }

  const sender = override === undefined ? await getEmailSender(db) : override;

  return sender ? { mailer, sender } : null;
};

/**
 * Get the code to log for an email that couldn’t be sent.
 * @param {unknown} error What sending threw.
 * @returns {string} The {@link EmailError}’s code, or `internal_error` for anything else.
 */
export const getEmailErrorCode = (error) =>
  error instanceof EmailError ? error.code : 'internal_error';

/**
 * Get whether email can be sent, for the settings.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @returns {Promise<{ available: boolean, sender: EmailSender | null }>} Whether the platform can
 * send email, e.g. the Cloudflare binding is configured, and the sender.
 */
export const getEmailStatus = async (db, platform, env) => ({
  available: platform.mailer?.isAvailable(env) ?? false,
  sender: await getEmailSender(db),
});

/**
 * Send an email from the sender.
 * @param {{ mailer: Mailer, sender: EmailSender }} transport What {@link getEmailTransport}
 * returned.
 * @param {any} env Platform bindings.
 * @param {{ to: string, subject: string, text: string }} email Email.
 * @returns {Promise<void>}
 * @throws {EmailError} If it couldn’t be sent.
 */
export const sendEmail = async ({ mailer, sender }, env, email) => {
  await mailer.send(env, { from: sender, ...email });
};
