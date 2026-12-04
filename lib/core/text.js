/**
 * Control characters, line breaks included.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_REGEX = /[\x00-\x1f\x7f]/;

/**
 * Check whether a value has a line break or another control character, which would break a header
 * or a single-line field, e.g. an API key or an email sender’s name.
 * @param {string} value Value.
 * @returns {boolean} Result.
 */
export const hasControlCharacters = (value) => CONTROL_CHARACTER_REGEX.test(value);
