/**
 * What the providers’ APIs share in their error responses.
 */

/**
 * Read the message of an error response, which the providers send as `message`, or `error` for an
 * OAuth endpoint.
 * @param {Response} response Response.
 * @returns {Promise<string | undefined>} Message, if there’s one.
 */
export const readErrorMessage = async (response) => {
  /** @type {any} */
  let details;

  try {
    details = await response.json();
  } catch {
    return undefined;
  }

  const message = details?.message ?? details?.error;

  return typeof message === 'string' && message ? message : undefined;
};

/**
 * Describe an error response.
 * @param {string} label Name of the provider, e.g. `GitHub`.
 * @param {number} status Status.
 * @param {string | undefined} message Message the provider sent, if any.
 * @returns {string} Description, e.g. `GitHub responded with 404: Not Found.`.
 */
export const describeErrorResponse = (label, status, message) =>
  `${label} responded with ${status}${message ? `: ${message}` : ''}.`;
