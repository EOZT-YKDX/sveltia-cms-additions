import { describe, expect, test, vi } from 'vitest';

import { EmailError } from '../../core/email.js';

import { mailer } from './mailer.js';

const EMAIL = {
  from: { address: 'cms@example.com', name: 'Example CMS' },
  to: 'ada@example.com',
  subject: 'Subject',
  text: 'Text',
};

describe('Cloudflare mailer', () => {
  test('is available with the binding only', () => {
    expect(mailer.isAvailable({ EMAIL: { send: () => undefined } })).toBe(true);
    expect(mailer.isAvailable({})).toBe(false);
    expect(mailer.isAvailable({ EMAIL: {} })).toBe(false);
  });

  test('sends through the binding, with the sender’s name if it has one', async () => {
    const send = vi.fn(async () => ({ messageId: '<id@example.com>' }));

    await mailer.send({ EMAIL: { send } }, EMAIL);
    await mailer.send({ EMAIL: { send } }, { ...EMAIL, from: { ...EMAIL.from, name: '' } });

    expect(send.mock.calls).toEqual([
      [
        {
          from: { email: 'cms@example.com', name: 'Example CMS' },
          to: 'ada@example.com',
          subject: 'Subject',
          text: 'Text',
        },
      ],
      [{ from: 'cms@example.com', to: 'ada@example.com', subject: 'Subject', text: 'Text' }],
    ]);
  });

  test('turns the binding’s errors into the core’s', async () => {
    /**
     * Get the error sending fails with.
     * @param {unknown} thrown What the binding throws.
     * @returns {Promise<EmailError>} Error.
     */
    const getError = async (thrown) => {
      try {
        await mailer.send(
          {
            EMAIL: {
              send: async () => {
                throw thrown;
              },
            },
          },
          EMAIL,
        );
      } catch (error) {
        return /** @type {EmailError} */ (error);
      }

      throw new Error('Sent');
    };

    /**
     * Create an error like the binding’s.
     * @param {string} code Code.
     * @returns {Error} Error.
     */
    const bindingError = (code) => Object.assign(new Error(`Error ${code}`), { code });

    await expect(getError(bindingError('E_SENDER_NOT_VERIFIED'))).resolves.toMatchObject({
      code: 'sender_not_verified',
      message: 'Error E_SENDER_NOT_VERIFIED',
    });
    await expect(getError(bindingError('E_SENDER_DOMAIN_NOT_AVAILABLE'))).resolves.toMatchObject({
      code: 'sender_not_verified',
    });
    await expect(getError(bindingError('E_RECIPIENT_PLAN_RESTRICTED'))).resolves.toMatchObject({
      code: 'recipient_not_allowed',
    });
    await expect(getError(bindingError('E_RECIPIENT_NOT_ALLOWED'))).resolves.toMatchObject({
      code: 'recipient_not_allowed',
    });
    await expect(getError(bindingError('E_RECIPIENT_SUPPRESSED'))).resolves.toMatchObject({
      code: 'recipient_suppressed',
    });
    await expect(getError(bindingError('E_DAILY_LIMIT_EXCEEDED'))).resolves.toMatchObject({
      code: 'rate_limited',
    });
    await expect(getError(bindingError('E_RATE_LIMIT_EXCEEDED'))).resolves.toMatchObject({
      code: 'rate_limited',
    });
    // Anything else, e.g. a malformed message, which throws a `TypeError` without a code
    await expect(getError(bindingError('E_SOMETHING_NEW'))).resolves.toMatchObject({
      code: 'send_failed',
    });
    await expect(getError(new TypeError('Bad message'))).resolves.toMatchObject({
      code: 'send_failed',
      message: 'Bad message',
    });
    await expect(getError('just a string')).resolves.toMatchObject({
      code: 'send_failed',
      message: 'just a string',
    });
    await expect(getError(null)).resolves.toBeInstanceOf(EmailError);
  });
});
