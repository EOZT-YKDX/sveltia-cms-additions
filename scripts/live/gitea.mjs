/**
 * Live test of the Gitea and Forgejo adapter: the service, on the in-memory platform, set up with
 * and used against a real instance seeded by `gitea.sh`, which runs it. It goes through the
 * routes: the setup and its checks, sessions and their tokens, signing out, the jobs that revoke
 * tokens once they’re no longer handed out, and the sweep. Run it with
 * `NODE_TLS_REJECT_UNAUTHORIZED=0 node scripts/live/gitea.mjs <gitea|forgejo> <port>`.
 */
/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';

import { forgejo, gitea } from '../../lib/git/gitea/index.js';

import {
  ADMIN_SECRET,
  clock,
  code,
  createChecks,
  createService,
  json,
  realNow,
} from './harness.mjs';

const [id, port] = process.argv.slice(2);

const provider = id === 'forgejo' ? forgejo : gitea;
const INSTANCE_URL = `https://localhost:${port}`;
const API = `${INSTANCE_URL}/api/v1`;
const BOTS = {
  editor: { login: 'cms-editor', password: 'editor-pass-123' },
  viewer: { login: 'cms-viewer', password: 'viewer-pass-123' },
};
const { check, info, report } = createChecks();
const service = await createService(provider);
const { send, createUser, getGit } = service;

/**
 * Send a request to the instance’s API with a token.
 * @param {string} path Path under the API.
 * @param {{ method?: string, token?: string, body?: any }} [options] Options.
 * @returns {Promise<Response>} Response.
 */
const requestInstance = (path, { method = 'GET', token, body } = {}) =>
  fetch(`${API}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `token ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
/**
 * Get the Basic `Authorization` header value of a user.
 * @param {string} login Username.
 * @param {string} password Password.
 * @returns {string} Value.
 */
const basic = (login, password) =>
  `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`;
/**
 * List a bot’s tokens on the instance.
 * @param {'editor' | 'viewer'} bot Bot.
 * @returns {Promise<{ id: number, name: string, created_at?: string }[]>} Tokens.
 */
const listTokens = async (bot) =>
  await fetch(`${API}/users/${BOTS[bot].login}/tokens?limit=50`, {
    headers: { Authorization: basic(BOTS[bot].login, BOTS[bot].password) },
  }).then((r) => r.json());

// Clean up tokens from earlier runs
for (const bot of ['editor', 'viewer']) {
  for (const { id: tokenId } of await listTokens(bot)) {
    await fetch(`${API}/users/${BOTS[bot].login}/tokens/${tokenId}`, {
      method: 'DELETE',
      headers: { Authorization: basic(BOTS[bot].login, BOTS[bot].password) },
    });
  }
}

/**
 * Connect the service to the instance.
 * @param {Record<string, any>} [overrides] Changes to the request body.
 * @returns {Promise<Response>} Response.
 */
const connect = (overrides = {}) =>
  send('POST', `/v1/setup/${id}`, {
    body: { url: INSTANCE_URL, repo: 'acme/site', ...BOTS, ...overrides },
    token: ADMIN_SECRET,
  });

await check('refuses a wrong password', async () => {
  assert.equal(
    await code(await connect({ editor: { ...BOTS.editor, password: 'nope' } })),
    'invalid_bot_credentials',
  );
});
await check('refuses a viewer bot that can write', async () => {
  assert.match(
    await code(await connect({ viewer: BOTS.editor, editor: BOTS.viewer })),
    /^bot_can(not)?_write$/,
  );
});
await check('refuses an editor bot that is an admin of the repository', async () => {
  assert.equal(
    await code(
      await connect({
        editor: { login: 'siteadmin', password: 'admin-pass-123' },
      }),
    ),
    'bot_is_admin',
  );
});
await check('refuses a repository the bots can’t see', async () => {
  assert.equal(await code(await connect({ repo: 'acme/missing' })), 'repository_not_found');
});

let status;

await check('connects, detecting whether tokens can be limited to the repository', async () => {
  const response = await connect();

  status = await json(response);
  assert.equal(response.status, 200, JSON.stringify(status));
  assert.equal(status.status, 'ok', JSON.stringify(status));
  assert.equal(status.repository_tokens, id === 'forgejo');
  assert.equal(status.default_branch, 'main');
});

// A user of each role
const editorSession = (await createUser('editor1', 'editor')).session;
const viewerSession = (await createUser('viewer1', 'viewer')).session;
let editorGit;
let viewerGit;

await check('mints a token per session with the bot of the role', async () => {
  editorGit = await getGit(editorSession);
  viewerGit = await getGit(viewerSession);
  assert.equal(editorGit.provider, id);
  const tokens = await listTokens('editor');

  assert.equal(tokens.length, 1);
  assert.match(tokens[0].name, /^sveltia-cms-additions-[0-9a-f]{8}-/);
  info(`tokens list created_at: ${tokens[0].created_at ? 'yes' : 'no'}`);
  assert.equal((await listTokens('viewer')).length, 1);
});

/**
 * Build a commit of a new file, authored by the person.
 * @param {string} message Message, which names the file.
 * @returns {Record<string, any>} Body.
 */
const commitBody = (message) => ({
  branch: 'main',
  message,
  author: { name: 'Editor One', email: 'editor1@users.noreply.example' },
  committer: { name: 'Editor One', email: 'editor1@users.noreply.example' },
  files: [
    {
      operation: 'create',
      path: `content/${message}-${realNow()}.md`,
      content: Buffer.from('hi').toString('base64'),
    },
  ],
});

await check('the editor token commits, with the person as author', async () => {
  const response = await requestInstance('/repos/acme/site/contents', {
    method: 'POST',
    token: editorGit.token,
    body: commitBody('editor-commit'),
  });
  const result = await response.json();

  assert.equal(response.status, 201, JSON.stringify(result).slice(0, 200));
  assert.equal(result.commit.author.name, 'Editor One');
  assert.equal(result.commit.author.email, 'editor1@users.noreply.example');
});

await check('the editor token can label a pull request’s issue (write:issue)', async () => {
  const response = await requestInstance('/repos/acme/site/labels', { token: editorGit.token });

  assert.equal(response.status, 200);
});

await check('the viewer token reads but can’t commit', async () => {
  assert.equal(
    (await requestInstance('/repos/acme/site/contents/README.md', { token: viewerGit.token }))
      .status,
    200,
  );
  const response = await requestInstance('/repos/acme/site/contents', {
    method: 'POST',
    token: viewerGit.token,
    body: commitBody('viewer-commit'),
  });

  assert.ok([403, 401].includes(response.status), `status ${response.status}`);
});

await check(
  id === 'forgejo'
    ? 'the token is limited to the repository'
    : 'the token reaches the bot’s other repositories, as Gitea can’t limit it',
  async () => {
    const response = await requestInstance('/repos/acme/other/contents/README.md', {
      token: editorGit.token,
    });

    if (id === 'forgejo') {
      assert.ok([403, 404].includes(response.status), `status ${response.status}`);
    } else {
      assert.equal(response.status, 200);
    }
  },
);

await check('signing out deletes the session’s token', async () => {
  await send('POST', '/v1/auth/sign-out', { token: viewerSession });
  assert.equal(
    (await requestInstance('/repos/acme/site/contents/README.md', { token: viewerGit.token }))
      .status,
    401,
  );
  assert.equal((await listTokens('viewer')).length, 0);
});

const connection = await provider.connect(service.db, await service.getKeys());

await check('a public member of the organization is found, a private one isn’t', async () => {
  assert.equal(await connection.isGroupMember('acme', 'ada'), true);
  assert.equal(await connection.isGroupMember('acme', 'grace'), false);
  assert.equal(await connection.isGroupMember('acme', 'cms-viewer'), false);
});

await check(
  'warns that a rule lets in public members only until the bot joins the organization',
  async () => {
    /**
     * Save a rule for the organization.
     * @returns {Promise<any>} Settings.
     */
    const saveRule = async () =>
      json(
        await send('PATCH', '/v1/settings', {
          body: { sign_up_rules: [{ type: `${id}_org`, org: 'acme', role: 'viewer' }] },
          token: service.adminToken,
        }),
      );

    const saved = await saveRule();

    assert.deepEqual(saved.limited_rule_groups, { acme: 'public' }, JSON.stringify(saved));

    const admin = { Authorization: basic('siteadmin', 'admin-pass-123') };
    const team = (
      await fetch(`${API}/orgs/acme/teams`, { headers: admin }).then((r) => r.json())
    ).find(({ name }) => name === 'members');

    await fetch(`${API}/teams/${team.id}/members/cms-editor`, { method: 'PUT', headers: admin });

    try {
      const settings = await json(await send('GET', '/v1/settings', { token: service.adminToken }));

      assert.deepEqual(settings.limited_rule_groups, {});
    } finally {
      await fetch(`${API}/teams/${team.id}/members/cms-editor`, {
        method: 'DELETE',
        headers: admin,
      });
    }

    assert.equal(
      (
        await send('PATCH', '/v1/settings', {
          body: { sign_up_rules: [] },
          token: service.adminToken,
        })
      ).status,
      200,
    );
  },
);

await check('looks a user up', async () => {
  assert.deepEqual(await connection.findUser('ada'), {
    id: (await connection.findUser('ada')).id,
    login: 'ada',
  });
  assert.equal(await connection.findUser('nobody-here'), null);
});

await check('a token is deleted once it’s no longer handed out', async () => {
  const before = editorGit.token;

  clock.offset = 61 * 60 * 1000;

  const after = (await getGit(editorSession)).token;

  assert.notEqual(after, before);
  // The run that deletes it is due within a couple of minutes
  clock.offset += 2 * 60 * 1000;
  await service.runJobs();
  assert.equal(
    (await requestInstance('/repos/acme/site/contents/README.md', { token: before })).status,
    401,
  );
  assert.equal(
    (await requestInstance('/repos/acme/site/contents/README.md', { token: after })).status,
    200,
  );
});

await check('the sweep deletes the site’s tokens the service no longer knows of', async () => {
  const prefix = (await listTokens('editor'))[0].name.replace(/[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/, '');
  /**
   * Create a token for the editor bot.
   * @param {string} name Name.
   * @returns {Promise<any>} Token.
   */
  const create = (name) =>
    fetch(`${API}/users/cms-editor/tokens`, {
      method: 'POST',
      headers: {
        Authorization: basic('cms-editor', 'editor-pass-123'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name, scopes: ['read:repository'] }),
    }).then((r) => r.json());
  const lost = await create(`${prefix}lost-token`);
  const other = await create('someone-else');

  // Reconnecting runs the revocations soon, with the sweep, once the tokens are old enough
  await connect({ replace: true });
  clock.offset += 10 * 60 * 1000;
  await service.runJobs();

  const names = (await listTokens('editor')).map(({ name }) => name);

  assert.ok(!names.includes(lost.name), `lost token kept: ${names}`);
  assert.ok(names.includes(other.name), 'another site’s token deleted');
});

report(id);
