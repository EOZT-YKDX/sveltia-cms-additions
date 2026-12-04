import { afterEach, describe, expect, test, vi } from 'vitest';

import { EmailError } from '../email-error.js';

import { sendThroughProvider } from './http.js';
import { postmark } from './postmark.js';
import { resend } from './resend.js';

/**
 * @import { OutgoingEmail } from '../../types.js';
 */

/** @type {OutgoingEmail} */
const EMAIL = {
  from: { address: 'cms@example.com', name: 'Example "CMS"' },
  to: 'ada@example.com',
  subject: 'Sign in',
  text: 'Hello',
};

/** @type {Request[]} */
let requests = [];

/**
 * Put a provider’s answer in place of `fetch`.
 * @param {Response | Error} response Response, or an error to throw as if it couldn’t be reached.
 */
const answer = (response) => {
  requests = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    requests.push(new Request(input, init));

    if (response instanceof Error) {
      throw response;
    }

    return response;
  });
};

/**
 * Get what sending through a provider throws.
 * @param {import('./http.js').HttpEmailProvider} provider Provider.
 * @returns {Promise<EmailError>} Error.
 */
const getError = async (provider) => {
  try {
    await sendThroughProvider(provider, 'key-1', EMAIL);
  } catch (error) {
    return /** @type {EmailError} */ (error);
  }

  throw new Error('Sent');
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Resend', () => {
  test('sends a plain-text email with the API key', async () => {
    answer(Response.json({ id: 'email-1' }));
    await sendThroughProvider(resend, 'key-1', EMAIL);

    const [request] = requests;

    expect(request.url).toBe('https://api.resend.com/emails');
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer key-1');
    await expect(request.json()).resolves.toEqual({
      from: '"Example \\"CMS\\"" <cms@example.com>',
      to: 'ada@example.com',
      subject: 'Sign in',
      text: 'Hello',
    });

    answer(Response.json({ id: 'email-2' }));
    await sendThroughProvider(resend, 'key-1', { ...EMAIL, from: { ...EMAIL.from, name: '' } });
    await expect(requests[0].json()).resolves.toMatchObject({ from: 'cms@example.com' });
  });

  test.each([
    [401, { name: 'validation_error', message: 'API key is invalid' }, 'api_key_rejected'],
    [401, { name: 'restricted_api_key', message: 'Restricted.' }, 'api_key_rejected'],
    [403, { name: 'suspended_api_key', message: 'This API key is suspended' }, 'api_key_rejected'],
    [
      403,
      { name: 'validation_error', message: 'The example.com domain is not verified.' },
      'sender_not_verified',
    ],
    [
      403,
      {
        name: 'validation_error',
        message: 'You can only send testing emails to your own email address (a@b.c).',
      },
      'recipient_not_allowed',
    ],
    [429, { name: 'daily_quota_exceeded', message: 'Quota.' }, 'rate_limited'],
    [429, { name: 'rate_limit_exceeded', message: 'Too many requests.' }, 'rate_limited'],
    [403, { name: 'invalid_permission', message: 'Scopes.' }, 'send_failed'],
    [500, { name: 'application_error', message: 'Oops.' }, 'send_failed'],
  ])('tells what a %i answer means', async (status, body, code) => {
    answer(Response.json(body, { status }));

    const error = await getError(resend);

    expect(error).toBeInstanceOf(EmailError);
    expect(error.code).toBe(code);
    expect(error.message).toBe(body.message);
  });
});

describe('Postmark', () => {
  test('sends a plain-text email with the server token', async () => {
    answer(Response.json({ ErrorCode: 0, Message: 'OK' }));
    await sendThroughProvider(postmark, 'key-1', EMAIL);

    const [request] = requests;

    expect(request.url).toBe('https://api.postmarkapp.com/email');
    expect(request.headers.get('x-postmark-server-token')).toBe('key-1');
    expect(request.headers.get('accept')).toBe('application/json');
    await expect(request.json()).resolves.toEqual({
      From: '"Example \\"CMS\\"" <cms@example.com>',
      To: 'ada@example.com',
      Subject: 'Sign in',
      TextBody: 'Hello',
      MessageStream: 'outbound',
    });

    answer(Response.json({ ErrorCode: 0, Message: 'OK' }));
    await sendThroughProvider(postmark, 'key-1', { ...EMAIL, from: { ...EMAIL.from, name: '' } });
    await expect(requests[0].json()).resolves.toMatchObject({ From: 'cms@example.com' });
  });

  test.each([
    [401, { ErrorCode: 10, Message: 'Bad token.' }, 'api_key_rejected'],
    [422, { ErrorCode: 10, Message: 'Bad token.' }, 'api_key_rejected'],
    [422, { ErrorCode: 406, Message: 'Inactive recipient.' }, 'recipient_suppressed'],
    [422, { ErrorCode: 412, Message: 'Pending approval.' }, 'recipient_not_allowed'],
    [
      422,
      { ErrorCode: 400, Message: 'The From address is not a confirmed Sender Signature.' },
      'sender_not_verified',
    ],
    [429, { Message: 'Slow down.' }, 'rate_limited'],
    [422, { ErrorCode: 300, Message: 'Invalid email request.' }, 'send_failed'],
  ])('tells what a %i answer means', async (status, body, code) => {
    answer(Response.json(body, { status }));

    const error = await getError(postmark);

    expect(error.code).toBe(code);
    expect(error.message).toBe(body.Message);
  });
});

describe('sendThroughProvider', () => {
  test('fails when the provider can’t be reached', async () => {
    answer(new TypeError('Network error'));

    const error = await getError(resend);

    expect(error.code).toBe('send_failed');
    expect(error.message).toMatch(/^Resend could not be reached/);
  });

  test('fails with the status when the answer isn’t JSON', async () => {
    answer(new Response('<html>Bad gateway</html>', { status: 502 }));
    await expect(getError(postmark)).resolves.toMatchObject({
      code: 'send_failed',
      message: 'Postmark answered 502.',
    });

    answer(Response.json('Bad gateway', { status: 502 }));
    await expect(getError(resend)).resolves.toMatchObject({
      code: 'send_failed',
      message: 'Resend answered 502.',
    });
  });
});
