/**
 * When the stored GitLab tokens are rotated.
 * @import { StoredTokenInfo } from './settings.js';
 */

/**
 * How often a stored token is rotated on the schedule.
 */
export const ROTATION_INTERVAL = 7 * 24 * 60 * 60 * 1000;

/**
 * How long before its expiry a stored token is rotated, at the latest.
 */
const EXPIRY_MARGIN = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a rotated token lasts, which keeps it usable for a while should the rotations stop.
 */
const ROTATED_LIFETIME_DAYS = 30;

/**
 * Get the expiry date of a rotated token.
 * @returns {string} Date, as `YYYY-MM-DD`.
 */
export const getRotatedExpiry = () =>
  new Date(Date.now() + ROTATED_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Get when a stored token is due to be rotated on the schedule.
 * @param {StoredTokenInfo} info Token.
 * @returns {number} Time.
 */
export const getRotationDueAt = ({ rotatedAt, expiresAt }) =>
  Math.min(
    rotatedAt + ROTATION_INTERVAL,
    expiresAt ? Date.parse(expiresAt) - EXPIRY_MARGIN : Infinity,
  );
