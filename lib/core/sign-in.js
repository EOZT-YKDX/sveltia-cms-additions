import { getErrorCode } from './git-provider.js';
import { HttpError } from './http/errors.js';
import { getSetting } from './settings.js';

/**
 * @import { Database } from '../types.js';
 * @import { GitProvider, GroupRule } from './git-provider.js';
 */

/**
 * Setting key of the sign-in methods turned on besides the password.
 */
export const SIGN_IN_METHODS_SETTING = 'sign_in_methods';

/**
 * Setting key of the sign-up rules.
 */
export const SIGN_UP_RULES_SETTING = 'sign_up_rules';

/**
 * Sign-in methods besides the password, which is always on, keyed by provider ID, e.g. `github`.
 * @typedef {Record<string, boolean>} SignInMethods
 */

/**
 * A rule that creates an account for someone who signs in without one. It can only create a new
 * account, never attach someone to an existing one, and it never gives the `admin` role.
 * @typedef {object} SignUpRule
 * @property {string} id ID.
 * @property {string} type Type, which names the provider’s group rule, e.g. `github_org` for
 * members of a GitHub organization. See {@link GroupRule}.
 * @property {string} org Group, e.g. a GitHub organization, which the service has to be able to
 * see the members of. The name predates other providers, and the CMS knows it.
 * @property {'editor' | 'viewer'} role Role of the accounts it creates.
 */

/**
 * Get the sign-in methods. Only the site’s provider is listed, as people can’t sign in with another
 * one, e.g. one the site used before.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<SignInMethods>} Methods. All off by default.
 */
export const getSignInMethods = async (db, provider) => ({
  [provider.id]: (await getSetting(db, SIGN_IN_METHODS_SETTING))?.[provider.id] === true,
});

/**
 * Check whether people can sign in with the provider: it’s connected to the repository, and can
 * sign people in over the connection, e.g. Gitea with an OAuth application. Whether an admin has
 * turned it on is another matter; see {@link getSignInMethods}.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<boolean>} Result.
 */
export const isProviderSignInAvailable = async (db, provider) =>
  (await provider.getRepository(db)) !== null && ((await provider.canSignIn?.(db)) ?? true);

/**
 * Check the sign-in methods sent by an admin.
 * @param {unknown} value Value.
 * @param {GitProvider} provider The site’s Git provider, the only one people can sign in with.
 * @returns {SignInMethods} Methods.
 * @throws {HttpError} If they’re invalid.
 */
export const validateSignInMethods = (value, provider) => {
  const enabled = /** @type {any} */ (value ?? {})[provider.id];

  if (typeof enabled !== 'boolean') {
    throw new HttpError(
      400,
      'invalid_sign_in_methods',
      `\`sign_in_methods.${provider.id}\` must be a boolean.`,
    );
  }

  return { [provider.id]: enabled };
};

/**
 * Get the sign-up rules.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider. Rules made for another one, before the
 * site changed providers, are left out.
 * @returns {Promise<SignUpRule[]>} Rules. None by default, so admins create everyone.
 */
export const getSignUpRules = async (db, provider) => {
  /** @type {SignUpRule[]} */
  const rules = (await getSetting(db, SIGN_UP_RULES_SETTING)) ?? [];

  return rules.filter(({ type }) => type === provider.groupRule.type);
};

/**
 * Check the sign-up rules sent by an admin. A group rule needs the service to be able to see who
 * belongs to the group, e.g. a GitHub App installed on the organization.
 * @param {unknown} value Value.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string | null} repository The site’s repository, as `owner/name`, if the provider is set
 * up.
 * @returns {SignUpRule[]} Rules.
 * @throws {HttpError} If they’re invalid.
 */
export const validateSignUpRules = (value, provider, repository) => {
  if (!Array.isArray(value) || value.length > 20) {
    throw new HttpError(400, 'invalid_rules', '`sign_up_rules` must be a list of up to 20 rules.');
  }

  const { groupRule } = provider;

  return value.map((rule) => {
    const { id, type, org, role } = rule ?? {};

    if (type !== groupRule.type || typeof org !== 'string' || !groupRule.isValidName(org)) {
      throw new HttpError(
        400,
        'invalid_rules',
        `A rule needs a ${provider.label} ${groupRule.label} name.`,
      );
    }

    if (role !== 'editor' && role !== 'viewer') {
      throw new HttpError(
        400,
        'invalid_rule_role',
        'A rule gives the editor or viewer role. Promote someone to admin by hand.',
      );
    }

    if (!groupRule.isConnected(org, repository)) {
      throw new HttpError(
        400,
        getErrorCode(provider, 'rule_group_not_connected'),
        `The service can’t see who belongs to this ${provider.label} ${groupRule.label}.`,
      );
    }

    return {
      id: typeof id === 'string' && id ? id : crypto.randomUUID(),
      type,
      org: groupRule.normalize(org),
      role,
    };
  });
};
