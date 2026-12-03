import { HttpError } from './http/errors.js';

/**
 * @import { Platform } from '../types.js';
 */

/**
 * A fixed-window rate limit.
 * @typedef {object} RateLimit
 * @property {string} key Counter key.
 * @property {number} limit Requests allowed per window.
 * @property {number} windowSeconds Window length.
 */

/**
 * Take back nothing, for a request that has been taken back from every limit already.
 * @returns {Promise<void>}
 */
const refundNothing = async () => {};

/**
 * Count a request against several rate limits at once. Each attempt is counted before it’s
 * checked, atomically, so parallel requests can’t all slip through before the first failure is
 * recorded. A limit that should only count failures is refunded once the attempt succeeds.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @param {RateLimit[]} limits Limits.
 * @param {object} [options] Options.
 * @param {boolean} [options.throwOnLimit] Whether to fail the request when a limit is reached, or
 * only tell, e.g. for work done in the background that mustn’t throw. Default: `true`.
 * @returns {Promise<{ allowed: boolean, refund: (keys?: string[]) => Promise<void> }>} Whether no
 * limit was reached, and a function that takes the request back from the given limits, or all of
 * them.
 * @throws {HttpError} If any limit is reached, unless told not to. The request isn’t counted against
 * the others then.
 */
export const consumeRateLimits = async (platform, env, limits, { throwOnLimit = true } = {}) => {
  const results = await Promise.all(
    limits.map(({ key, limit, windowSeconds }) =>
      platform.rateLimits.consume(env, key, { limit, windowSeconds }),
    ),
  );

  const counted = limits.filter((_, index) => results[index].allowed).map(({ key }) => key);

  /**
   * Take the request back from the given limits.
   * @param {string[]} [keys] Counter keys. Default: every limit the request was counted against.
   * @returns {Promise<void>}
   */
  const refund = async (keys = counted) => {
    await Promise.all(
      keys
        .filter((key) => counted.includes(key))
        .map((key) => platform.rateLimits.refund(env, key)),
    );
  };

  const blocked = results.find(({ allowed }) => !allowed);

  if (blocked) {
    await refund();

    if (!throwOnLimit) {
      return { allowed: false, refund: refundNothing };
    }

    throw new HttpError(429, 'too_many_attempts', 'Too many attempts. Try again later.', {
      'Retry-After': String(blocked.retryAfter),
    });
  }

  return { allowed: true, refund };
};
