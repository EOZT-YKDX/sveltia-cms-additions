import { getAllowedDomains, setAllowedDomains } from '../allowed-domains.js';
import { logAudit } from '../audit.js';
import { requireDataKeys } from '../auth/index.js';
import { requireSession } from '../auth/session.js';
import { toPublicUser } from '../auth/users.js';
import {
  getCommitAuthorMode,
  setCommitAuthorMode,
  validateCommitAuthorMode,
} from '../commit-author.js';
import { PRODUCT_NAME } from '../constants.js';
import { getCredentials, setCredentials, validateCredentials } from '../credentials.js';
import {
  EmailError,
  getCmsPages,
  getEmailErrorCode,
  getEmailStatus,
  getEmailTransport,
  recordCmsPage,
  sendEmail,
  setEmailSender,
  validateCmsPage,
  validateEmailSender,
} from '../email.js';
import { getErrorCode } from '../git-provider.js';
import { readJson } from '../http/body.js';
import { HttpError } from '../http/errors.js';
import { consumeRateLimits } from '../rate-limit.js';
import { setSetting } from '../settings.js';
import {
  EMAIL_SIGN_IN_METHOD,
  getSignInMethods,
  getSignUpRules,
  SIGN_IN_METHODS_SETTING,
  SIGN_UP_RULES_SETTING,
  validateSignInMethods,
  validateSignUpRules,
} from '../sign-in.js';

/**
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 * @import { GroupVisibility } from '../git-provider.js';
 * @import { SignUpRule } from '../sign-in.js';
 */

/**
 * How long to wait for the provider to say which members of the sign-up rules’ groups the service
 * can see, as the settings are shown, and saved, without the answers it hasn’t given by then.
 */
export const GROUP_VISIBILITY_TIMEOUT = 3000;

/**
 * Ask the provider which members of the sign-up rules’ groups the service can see, where the
 * repository alone can’t tell, e.g. a GitLab project access token sees none of those of a private
 * group, and a Gitea bot outside an organization only its public members. Nothing is asked while
 * the connection can’t be read, e.g. the data key is locked, and an answer that takes longer than
 * {@link GROUP_VISIBILITY_TIMEOUT} is left out.
 * @param {Context<AppEnv>} c Hono context.
 * @param {string[]} groups Groups.
 * @returns {Promise<Map<string, GroupVisibility>>} The provider’s answers, without the groups it
 * couldn’t answer for.
 */
const getRuleGroupVisibility = async (c, groups) => {
  /** @type {Map<string, GroupVisibility>} */
  const visibility = new Map();
  const unique = [...new Set(groups)];

  if (!unique.length) {
    return visibility;
  }

  const db = c.get('db');
  const provider = c.get('gitProvider');
  /** @type {import('../git-provider.js').ProviderConnection | null} */
  let connection;

  try {
    connection = await provider.connect(db, await requireDataKeys(c));
  } catch {
    return visibility;
  }

  const getGroupVisibility = connection?.getGroupVisibility?.bind(connection);

  if (!getGroupVisibility) {
    return visibility;
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<null>} */
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), GROUP_VISIBILITY_TIMEOUT);
  });
  // At once, and no longer than a few seconds, so a provider that stalls doesn’t hold up the
  // settings, which every visit to the Administration page loads
  const answers = await Promise.all(
    unique.map((group) => Promise.race([getGroupVisibility(group), timeout])),
  );

  clearTimeout(timer);

  unique.forEach((group, index) => {
    const answer = answers[index];

    if (answer) {
      visibility.set(group, answer);
    }
  });

  return visibility;
};

/**
 * Refuse a sign-up rule an admin adds for a group the service can’t see the members of at all. A
 * rule kept as it was is left, with a warning in the settings, as is one for a group whose public
 * members only can be seen, and one the provider couldn’t answer for: sign-up then tells someone
 * the provider couldn’t check.
 * @param {Context<AppEnv>} c Hono context.
 * @param {SignUpRule[]} rules Rules, as they’ll be saved.
 * @param {Map<string, GroupVisibility>} visibility What the service can see of their groups.
 * @returns {Promise<void>}
 * @throws {HttpError} If the service can’t see the members of a new rule’s group.
 */
const checkAddedRuleGroups = async (c, rules, visibility) => {
  const provider = c.get('gitProvider');
  const current = new Set((await getSignUpRules(c.get('db'), provider)).map(({ org }) => org));
  const hidden = rules.find(({ org }) => !current.has(org) && visibility.get(org) === 'none');

  if (hidden) {
    throw new HttpError(
      400,
      getErrorCode(provider, 'rule_group_not_connected'),
      `The service can’t see who belongs to the ${provider.label} ${provider.groupRule.label} ` +
        `${hidden.org}.`,
    );
  }
};

/**
 * Rate limit on test emails, which go to the admin sending them, so a stolen session can’t spend
 * the account’s sending limits.
 */
const TEST_EMAIL_LIMIT = { limit: 5, windowSeconds: 600 };

/**
 * Register the settings endpoints, which only admins can use: the allowed domains, the commit
 * author, sign-in methods and sign-up rules, the email sender and the CMS pages its links lead to,
 * and the shared credentials. The Git provider’s own settings, e.g. the GitHub App’s, are its
 * adapter’s.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerSettingsRoutes = (app, platform) => {
  app.use('/v1/settings', requireSession(platform, { role: 'admin' }));
  app.use('/v1/settings/*', requireSession(platform, { role: 'admin' }));

  /**
   * Get the plain settings.
   * @param {Context<AppEnv>} c Hono context.
   * @param {Map<string, GroupVisibility>} [visibility] What the service can see of the sign-up
   * rules’ groups, if it’s been asked already.
   * @returns {Promise<Record<string, any>>} Settings.
   */
  const getSettings = async (c, visibility) => {
    const db = c.get('db');
    const provider = c.get('gitProvider');
    const rules = await getSignUpRules(db, provider);
    const groups =
      visibility ??
      (await getRuleGroupVisibility(
        c,
        rules.map(({ org }) => org),
      ));

    return {
      allowed_domains: await getAllowedDomains(db),
      commit_author: await getCommitAuthorMode(db),
      sign_in_methods: await getSignInMethods(db, provider),
      // Whether the provider can sign people in over the connection, e.g. Gitea only with an OAuth
      // application, so the CMS can say why turning it on does nothing
      sign_in_available: (await provider.canSignIn?.(db)) ?? true,
      sign_up_rules: rules,
      // Whether the platform can send email, e.g. the Cloudflare binding is configured, and from
      // whom, which signing in with a link sent by email needs
      email: await getEmailStatus(db, platform, c.env),
      // The CMS pages a link sent by email may lead to, one per origin
      cms_pages: await getCmsPages(db),
      // The rules’ groups whose members the service can see only some of, `public`, or `none` of,
      // so the CMS can warn that the rule lets fewer people in, or nobody
      limited_rule_groups: Object.fromEntries(
        [...groups].filter(
          ([group, seen]) => seen !== 'all' && rules.some(({ org }) => org === group),
        ),
      ),
    };
  };

  app.get('/v1/settings', async (c) => c.json(await getSettings(c)));

  app.patch('/v1/settings', async (c) => {
    const db = c.get('db');
    const body = await readJson(c);
    const actorId = c.get('user').id;

    const keys = [
      'allowed_domains',
      'commit_author',
      'sign_in_methods',
      'sign_up_rules',
      'email_sender',
      'cms_page',
    ];

    if (!keys.some((key) => key in body)) {
      throw new HttpError(400, 'invalid_body', 'Nothing to change.');
    }

    // Check everything before saving anything: the allowed domains are checked as they’re saved
    const commitAuthor =
      'commit_author' in body ? validateCommitAuthorMode(body.commit_author) : undefined;

    const signInMethods =
      'sign_in_methods' in body
        ? validateSignInMethods(body.sign_in_methods, c.get('gitProvider'))
        : undefined;

    const emailSender = 'email_sender' in body ? validateEmailSender(body.email_sender) : undefined;

    // The page the admin is saving from, which a link sent by email may then lead to
    const cmsPage =
      'cms_page' in body ? validateCmsPage(body.cms_page, c.req.header('origin')) : undefined;

    // Turning on what can’t work would offer people a sign-in button that fails. A method that’s
    // on already is left as it is, as the CMS sends it along with the sign-up rules, and `/version`
    // doesn’t offer it until it can work
    const { id: providerId } = c.get('gitProvider');
    const currentMethods = await getSignInMethods(db, c.get('gitProvider'));

    if (
      signInMethods?.[providerId] &&
      !currentMethods[providerId] &&
      !((await c.get('gitProvider').canSignIn?.(db)) ?? true)
    ) {
      throw new HttpError(
        409,
        'provider_sign_in_unavailable',
        `Signing in with ${c.get('gitProvider').label} needs an OAuth application first.`,
      );
    }

    // The sender may be set in the same request
    if (
      signInMethods?.[EMAIL_SIGN_IN_METHOD] &&
      !currentMethods[EMAIL_SIGN_IN_METHOD] &&
      !(await getEmailTransport(db, platform, c.env, { sender: emailSender }))
    ) {
      throw new HttpError(
        409,
        'email_sign_in_unavailable',
        'Signing in with a link sent by email needs email sending and a sender address first.',
      );
    }

    const signUpRules =
      'sign_up_rules' in body
        ? validateSignUpRules(
            body.sign_up_rules,
            c.get('gitProvider'),
            await c.get('gitProvider').getRepository(db),
          )
        : undefined;

    const visibility = signUpRules
      ? await getRuleGroupVisibility(
          c,
          signUpRules.map(({ org }) => org),
        )
      : undefined;

    if (signUpRules) {
      await checkAddedRuleGroups(
        c,
        signUpRules,
        /** @type {Map<string, GroupVisibility>} */ (visibility),
      );
    }

    /** @type {Record<string, any>} */
    const changes = {};

    if ('allowed_domains' in body) {
      // The site the admin is using must stay allowed, or they’d lock themselves out
      changes.allowed_domains = await setAllowedDomains(db, body.allowed_domains, {
        actorId,
        currentOrigin: c.req.header('origin'),
      });
    }

    if (commitAuthor) {
      await setCommitAuthorMode(db, commitAuthor, { actorId });
      changes.commit_author = commitAuthor;
    }

    if (signInMethods) {
      // The methods left out stay as they are
      const methods = { ...currentMethods, ...signInMethods };

      await setSetting(db, SIGN_IN_METHODS_SETTING, methods, { actorId });
      changes.sign_in_methods = methods;
    }

    if (emailSender !== undefined) {
      await setEmailSender(db, emailSender, { actorId });
      changes.email_sender = emailSender;
    }

    if (cmsPage) {
      const pages = await recordCmsPage(db, cmsPage, { actorId });

      // Logged only once it changes, as the CMS sends it with every save
      if (pages) {
        changes.cms_pages = pages;
      }
    }

    if (signUpRules) {
      await setSetting(db, SIGN_UP_RULES_SETTING, signUpRules, { actorId });
      changes.sign_up_rules = signUpRules;
    }

    await logAudit(db, { action: 'settings.update', actorId, meta: changes });

    return c.json(await getSettings(c, visibility));
  });

  // Send a test email to the admin, from the sender, so they find out now if the domain isn’t set
  // up to send from, rather than when people try to sign in
  app.post('/v1/settings/email/test', async (c) => {
    const db = c.get('db');
    const user = c.get('user');
    const to = toPublicUser(user).email;
    const transport = await getEmailTransport(db, platform, c.env);

    if (!transport) {
      throw new HttpError(
        409,
        'email_unavailable',
        'Sending email needs the platform to support it and a sender address.',
      );
    }

    if (!to) {
      throw new HttpError(409, 'no_email', 'Your account has no email address to send to.');
    }

    await consumeRateLimits(platform, c.env, [
      { key: `email_test:user:${user.id}`, ...TEST_EMAIL_LIMIT },
    ]);

    let failed = false;
    /** @type {unknown} */
    let failure;

    try {
      await sendEmail(transport, c.env, {
        to,
        subject: `Test email from ${PRODUCT_NAME}`,
        text:
          `This is a test email from ${PRODUCT_NAME} at ${platform.getBaseURL(c.req.raw)}, ` +
          `sent by ${user.username}. It means email can be sent from ${transport.sender.address}.`,
      });
    } catch (error) {
      failed = true;
      failure = error;
    }

    await logAudit(db, {
      action: 'settings.email_test',
      actorId: user.id,
      ...(failed ? { meta: { error: getEmailErrorCode(failure) } } : {}),
    });

    if (failure instanceof EmailError) {
      throw new HttpError(502, `email_${failure.code}`, failure.message);
    }

    if (failed) {
      throw failure;
    }

    return c.json({ sent: true, to });
  });

  // The credentials every user gets, e.g. API keys and the deploy hook. Only the services are
  // logged, not the values
  app.put('/v1/settings/credentials', async (c) => {
    const db = c.get('db');
    const keys = await requireDataKeys(c);
    const credentials = validateCredentials(await readJson(c));
    const actorId = c.get('user').id;

    await setCredentials(db, keys, credentials, { actorId });
    await logAudit(db, {
      action: 'settings.credentials',
      actorId,
      meta: {
        api_keys: Object.keys(credentials.api_keys),
        deploy_hook: !!credentials.deploy_hook,
      },
    });
    // Open tabs load them again; the values aren’t sent over the socket
    await platform.realtime?.broadcast(c.env, { type: 'credentials' });

    return c.json(await getCredentials(db, keys));
  });
};
