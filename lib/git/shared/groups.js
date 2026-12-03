/**
 * What the providers’ group rules share, e.g. GitHub’s organizations and GitLab’s groups.
 */

/**
 * Normalize the name of a group, which the providers treat as case-insensitive.
 * @param {string} name Name, e.g. an organization or a group path.
 * @returns {string} Name.
 */
export const normalizeGroupName = (name) => name.toLowerCase();

/**
 * Check whether an organization owns a repository, whose members the service can then see.
 * @param {string} org Organization.
 * @param {string | null} repository Repository, as `owner/name`.
 * @returns {boolean} Result.
 */
export const ownsRepository = (org, repository) =>
  org.toLowerCase() === repository?.split('/')[0].toLowerCase();
