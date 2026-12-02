/**
 * Live test of the GitLab adapter: the service, on the in-memory platform, set up with and used
 * against a real GitLab CE started by `gitlab.sh`, which runs it. It seeds the instance with a
 * project in a subgroup, the project access tokens of each role and a user’s personal access token,
 * then goes through the routes: the setup and its checks, sessions and their tokens, commits, group
 * membership, and the rotations when someone loses access and on the schedule, with both rotation
 * endpoints. Run it with
 * `NODE_TLS_REJECT_UNAUTHORIZED=0 node scripts/live/gitlab.mjs <port> <root token>`.
 */
/* eslint-disable no-console */
import assert from 'node:assert/strict';

import { gitlab } from '../../lib/git/gitlab/index.js';
import { getConnectionConfig } from '../../lib/git/gitlab/settings.js';

import {
  ADMIN_SECRET,
  clock,
  code,
  createChecks,
  createService,
  json,
  realNow,
} from './harness.mjs';

const [port, rootToken] = process.argv.slice(2);

if (!port || !rootToken) {
  console.error('Usage: node scripts/live/gitlab.mjs <port> <root token>');
  process.exit(2);
}

const INSTANCE_URL = `https://localhost:${port}`;
const API = `${INSTANCE_URL}/api/v4`;
const PROJECT = 'acme/web/site';
const { check, info, report } = createChecks();
/**
 * Send a request to the instance’s API, as root unless another token is given.
 * @param {string} path Path under the API.
 * @param {{ method?: string, token?: string, body?: any }} [options] Options.
 * @returns {Promise<Response>} Response.
 */
const requestInstance = (path, { method = 'GET', token = rootToken, body } = {}) =>
  fetch(`${API}${path}`, {
    method,
    headers: {
      'PRIVATE-TOKEN': token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
/**
 * Send a request to the instance’s API as root, and read the JSON response.
 * @param {string} path Path under the API.
 * @param {{ method?: string, body?: any }} [options] Options.
 * @returns {Promise<any>} Body.
 * @throws {Error} If the instance responds with an error.
 */
const root = async (path, options) => {
  const response = await requestInstance(path, options);
  const body = response.status === 204 ? null : await response.json();

  if (!response.ok) {
    throw new Error(
      `${options?.method ?? 'GET'} ${path}: ${response.status} ${JSON.stringify(body)}`,
    );
  }

  return body;
};
/**
 * Check whether a token can still read the project.
 * @param {string} token Token.
 * @returns {Promise<number>} Status.
 */
const readWith = async (token) =>
  (await requestInstance(`/projects/${encodeURIComponent(PROJECT)}`, { token })).status;

// Seed what’s missing: users, a group with a subgroup and the project in it
/**
 * Find a user, or create them.
 * @param {string} username Username.
 * @returns {Promise<{ id: number }>} User.
 */
const ensureUser = async (username) =>
  (await root(`/users?username=${username}`))[0] ??
  root('/users', {
    method: 'POST',
    body: {
      username,
      name: username,
      email: `${username}@example.com`,
      password: 'Xv8qJ4nQm3Rt6Lp9Wz2k',
      skip_confirmation: true,
    },
  });
/**
 * Find a group, or create it.
 * @param {string} path Path.
 * @param {number} [parentId] Parent group.
 * @returns {Promise<{ id: number }>} Group.
 */
const ensureGroup = async (path, parentId) => {
  const full = parentId ? `acme/${path}` : path;
  const response = await requestInstance(`/groups/${encodeURIComponent(full)}`);

  return response.ok
    ? response.json()
    : root('/groups', {
        method: 'POST',
        body: { name: path, path, visibility: 'private', parent_id: parentId },
      });
};
/**
 * Add a member, unless they’re one already.
 * @param {string} target `groups/:id` or `projects/:id`.
 * @param {number} userId User.
 * @param {number} level Access level.
 */
const addMember = async (target, userId, level) => {
  if (!(await requestInstance(`/${target}/members/${userId}`)).ok) {
    await root(`/${target}/members`, {
      method: 'POST',
      body: { user_id: userId, access_level: level },
    });
  }
};

const [ada, grace, personal] = await Promise.all(
  ['ada', 'grace', 'cms-editor'].map((username) => ensureUser(username)),
);
const acme = await ensureGroup('acme');
const web = await ensureGroup('web', acme.id);
const project =
  (await requestInstance(`/projects/${encodeURIComponent(PROJECT)}`).then((r) =>
    r.ok ? r.json() : null,
  )) ??
  (await root('/projects', {
    method: 'POST',
    body: {
      name: 'site',
      path: 'site',
      namespace_id: web.id,
      visibility: 'private',
      initialize_with_readme: true,
    },
  }));

// Ada is a member of the top group, so of the project too; Grace only of the project
await addMember(`groups/${acme.id}`, ada.id, 10);
await addMember(`projects/${project.id}`, grace.id, 20);
await addMember(`projects/${project.id}`, personal.id, 30);

// The default branch as GitLab protects it on a new project: only Maintainers can push
await requestInstance(`/projects/${project.id}/protected_branches/main`, { method: 'DELETE' });
await root(`/projects/${project.id}/protected_branches`, {
  method: 'POST',
  body: { name: 'main', push_access_level: 40, merge_access_level: 40 },
});

const expiresAt = new Date(realNow() + 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
/**
 * Create a project access token.
 * @param {string} name Name.
 * @param {number} level Access level.
 * @param {string[]} scopes Scopes.
 * @returns {Promise<string>} Token.
 */
const createProjectToken = async (name, level, scopes) =>
  (
    await root(`/projects/${project.id}/access_tokens`, {
      method: 'POST',
      body: { name, access_level: level, scopes, expires_at: expiresAt },
    })
  ).token;

const TOKENS = {
  editor: await createProjectToken('cms-editor', 30, ['api']),
  viewer: await createProjectToken('cms-viewer', 20, ['read_api', 'self_rotate']),
  maintainer: await createProjectToken('cms-maintainer', 40, ['api']),
  developerViewer: await createProjectToken('cms-viewer-dev', 30, ['read_api', 'self_rotate']),
  viewerWithoutRotation: await createProjectToken('cms-viewer-norotate', 20, ['read_api']),
  personal: (
    await root(`/users/${personal.id}/personal_access_tokens`, {
      method: 'POST',
      body: { name: 'cms-editor', scopes: ['api'], expires_at: expiresAt },
    })
  ).token,
};

const service = await createService(gitlab);
const { send, createUser, getGit, db } = service;

/**
 * Connect the service to the instance.
 * @param {Record<string, any>} [overrides] Changes to the request body.
 * @returns {Promise<Response>} Response.
 */
const connect = (overrides = {}) =>
  send('POST', '/v1/setup/gitlab', {
    body: {
      url: INSTANCE_URL,
      project: PROJECT,
      editor_token: TOKENS.editor,
      viewer_token: TOKENS.viewer,
      ...overrides,
    },
    token: ADMIN_SECRET,
  });

await check('refuses a token GitLab doesn’t know', async () => {
  assert.equal(await code(await connect({ editor_token: 'glpat-unknown' })), 'invalid_token');
});
await check('refuses a token with the Maintainer role', async () => {
  assert.equal(
    await code(await connect({ editor_token: TOKENS.maintainer })),
    'token_is_maintainer',
  );
});
await check('refuses a viewer token with the Developer role', async () => {
  assert.equal(
    await code(await connect({ viewer_token: TOKENS.developerViewer })),
    'token_can_write',
  );
});
await check('refuses a viewer token that can’t rotate itself', async () => {
  assert.equal(
    await code(await connect({ viewer_token: TOKENS.viewerWithoutRotation })),
    'token_scope_missing',
  );
});
await check('refuses a project the tokens can’t see', async () => {
  assert.equal(await code(await connect({ project: 'acme/web/missing' })), 'project_not_found');
});

await check('connects, telling the editor token can’t push to the protected branch', async () => {
  const response = await connect();
  const status = await json(response);

  assert.equal(response.status, 200, JSON.stringify(status));
  assert.equal(status.status, 'ok', JSON.stringify(status));
  assert.equal(status.default_branch, 'main');
  assert.equal(status.default_branch_writable, false);
});

await check('tells the branch is writable once Developers can push to it', async () => {
  await root(`/projects/${project.id}/protected_branches/main`, { method: 'DELETE' });
  await root(`/projects/${project.id}/protected_branches`, {
    method: 'POST',
    body: { name: 'main', push_access_level: 30, merge_access_level: 30 },
  });

  const status = await json(
    await send('GET', '/v1/settings/gitlab', { token: service.adminToken }),
  );

  assert.equal(status.default_branch_writable, true, JSON.stringify(status));
});

const editor1 = await createUser('editor1', 'editor');
const editor2 = await createUser('editor2', 'editor');
const viewer1 = await createUser('viewer1', 'viewer');
let editorGit;
let viewerGit;

await check('hands out the token of the role, for an hour at most', async () => {
  editorGit = await getGit(editor1.session);
  viewerGit = await getGit(viewer1.session);
  assert.equal(editorGit.provider, 'gitlab');
  assert.equal(editorGit.token, TOKENS.editor);
  assert.equal(viewerGit.token, TOKENS.viewer);
  assert.ok(Date.parse(editorGit.expires_at) <= Date.now() + 60 * 60 * 1000);
});

/**
 * Commit a new file, authored by the person.
 * @param {string} token Token.
 * @param {string} message Message, which names the file.
 * @returns {Promise<Response>} Response.
 */
const commit = (token, message) =>
  requestInstance(`/projects/${project.id}/repository/commits`, {
    method: 'POST',
    token,
    body: {
      branch: 'main',
      commit_message: message,
      author_name: 'Editor One',
      author_email: 'editor1@users.noreply.example',
      actions: [
        { action: 'create', file_path: `content/${message}-${realNow()}.md`, content: 'hi' },
      ],
    },
  });

await check('the editor token commits, with the person as author', async () => {
  const response = await commit(editorGit.token, 'editor-commit');
  const result = await response.json();

  assert.equal(response.status, 201, JSON.stringify(result).slice(0, 200));
  assert.equal(result.author_name, 'Editor One');
  assert.equal(result.author_email, 'editor1@users.noreply.example');
});

await check('the viewer token reads but can’t commit', async () => {
  assert.equal(await readWith(viewerGit.token), 200);
  assert.equal((await commit(viewerGit.token, 'viewer-commit')).status, 403);
});

const connection = await gitlab.connect(db, await service.getKeys());

// A project access token is a member of the project only, which GitLab doesn’t let list the members
// of its private groups
await check('can’t tell who belongs to a private group with a project access token', async () => {
  assert.equal(await connection.isGroupMember('acme', 'ada'), null);
  assert.equal(await connection.isGroupMember('acme/web', 'ada'), null);
  assert.equal(await connection.isGroupMember('acme', 'nobody-here'), false);
});

/**
 * Save a sign-up rule for a group.
 * @param {string} group Group path.
 * @returns {Promise<Response>} Response.
 */
const saveRule = (group) =>
  send('PATCH', '/v1/settings', {
    body: { sign_up_rules: [{ type: 'gitlab_group', org: group, role: 'viewer' }] },
    token: service.adminToken,
  });

await check('refuses a sign-up rule for a group the project access token can’t see', async () => {
  assert.equal(await code(await saveRule('acme')), 'rule_group_not_connected');
});

await check('looks a user up', async () => {
  assert.deepEqual(await connection.findUser('Ada'), { id: String(ada.id), login: 'ada' });
  assert.equal(await connection.findUser('nobody-here'), null);
});

/**
 * Get the stored connection.
 * @returns {Promise<import('../../lib/git/gitlab/settings.js').GitLabConfig>} Connection.
 */
const getStored = async () =>
  /** @type {any} */ (await getConnectionConfig(db, await service.getKeys()));

// Every role’s token is, as the service can’t tell which ones the person still has
await check('rotates the tokens when an editor is deleted', async () => {
  const before = (await getStored()).editorToken;

  assert.equal(
    (await send('DELETE', `/v1/users/${editor2.id}`, { token: service.adminToken })).status,
    200,
  );
  await service.runJobs();

  const stored = await getStored();

  assert.notEqual(stored.editorToken, before);
  assert.equal(await readWith(before), 401);
  assert.equal(await readWith(stored.editorToken), 200);
  assert.equal((await getGit(editor1.session)).token, stored.editorToken);
  assert.notEqual(stored.viewerToken, TOKENS.viewer);
  assert.equal(await readWith(TOKENS.viewer), 401);
  assert.equal(await readWith(stored.viewerToken), 200);
  info(`a project access token rotated itself with the ${stored.editor.rotateVia} endpoint`);
  info(`the rotated token expires on ${stored.editor.expiresAt}`);
});

await check('rotates the tokens when a viewer is deleted', async () => {
  const before = await getStored();

  assert.equal(
    (await send('DELETE', `/v1/users/${viewer1.id}`, { token: service.adminToken })).status,
    200,
  );
  await service.runJobs();

  const stored = await getStored();

  assert.notEqual(stored.viewerToken, before.viewerToken);
  assert.notEqual(stored.editorToken, before.editorToken);
  assert.equal(await readWith(before.viewerToken), 401);
  assert.equal(await readWith(stored.viewerToken), 200);
  info(`the viewer token rotated itself with the ${stored.viewer.rotateVia} endpoint`);
});

await check('rotates both tokens on the schedule', async () => {
  const before = await getStored();

  clock.offset += 8 * 24 * 60 * 60 * 1000;
  await service.runJobs();

  const stored = await getStored();

  assert.notEqual(stored.editorToken, before.editorToken);
  assert.notEqual(stored.viewerToken, before.viewerToken);
  assert.equal(await readWith(stored.editorToken), 200);
  assert.equal(await readWith(stored.viewerToken), 200);
});

// The session has expired, as the clock is a week ahead
service.adminToken = await service.signInAdmin();

await check('a personal access token rotates itself with the personal endpoint', async () => {
  const { viewerToken } = await getStored();
  const response = await send('PUT', '/v1/settings/gitlab', {
    body: {
      url: INSTANCE_URL,
      project: PROJECT,
      editor_token: TOKENS.personal,
      viewer_token: viewerToken,
    },
    token: service.adminToken,
  });

  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  const editor3 = await createUser('editor3', 'editor');

  assert.equal((await getGit(editor3.session)).token, TOKENS.personal);
  await send('DELETE', `/v1/users/${editor3.id}`, { token: service.adminToken });
  await service.runJobs();

  const stored = await getStored();

  assert.notEqual(stored.editorToken, TOKENS.personal);
  assert.equal(stored.editor.rotateVia, 'personal');
  assert.equal(await readWith(TOKENS.personal), 401);
  assert.equal(await readWith(stored.editorToken), 200);
});

// The user whose token it is can be a Guest of the top group, unlike a project bot, and then sees who
// belongs to it
await check('tells who belongs to a private group with a token of a member of it', async () => {
  await addMember(`groups/${acme.id}`, personal.id, 10);

  const memberConnection = await gitlab.connect(db, await service.getKeys());

  assert.equal(await memberConnection.isGroupMember('acme', 'ada'), true);
  assert.equal(await memberConnection.isGroupMember('acme/web', 'ada'), true);
  assert.equal(await memberConnection.isGroupMember('acme', 'grace'), false);
  assert.equal((await saveRule('acme')).status, 200);
});

// Last, as it revokes the viewer token: what the service guards against when it never rotates a
// token twice at once
await check(
  'GitLab revokes the new token when a replaced one is used to rotate again',
  async () => {
    const { viewerToken } = await getStored();
    /**
     * Rotate a token with the project’s endpoint.
     * @param {string} token Token.
     * @returns {Promise<any>} Response body.
     */
    const rotate = async (token) =>
      (
        await requestInstance(`/projects/${project.id}/access_tokens/self/rotate`, {
          method: 'POST',
          token,
        })
      ).json();
    const { token: next } = await rotate(viewerToken);

    assert.equal(await readWith(next), 200);
    await rotate(viewerToken);
    assert.equal(await readWith(next), 401);
  },
);

report('gitlab');
