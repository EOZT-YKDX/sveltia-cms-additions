import { createConnectionStore } from '../shared/connection-store.js';

/**
 * The settings of the connection to a Gitea or Forgejo instance, under the provider’s ID, e.g.
 * `gitea_connection`.
 * @import { Database, DataKeys } from '../../types.js';
 */

/**
 * A bot account the service mints tokens for, with access to the repository and nothing else.
 * @typedef {object} BotAccount
 * @property {string} login Username.
 * @property {string} id The instance’s ID of the account, as a string.
 */

/**
 * The connection, without its secrets.
 * @typedef {object} GiteaConnectionInfo
 * @property {string} url URL of the instance, without a trailing slash.
 * @property {string} owner Owner of the repository.
 * @property {string} name Name of the repository.
 * @property {boolean} repositoryTokens Whether the instance can limit a token to the repository,
 * as Forgejo can.
 * @property {BotAccount} editor Bot account with write access, whose tokens editors and admins
 * get.
 * @property {BotAccount} viewer Bot account with read access, whose tokens viewers get.
 * @property {string | null} clientId Client ID of the OAuth application people sign in with, if
 * any.
 */

/**
 * The connection with its secrets.
 * @typedef {GiteaConnectionInfo & { editorPassword: string, viewerPassword: string,
 * clientSecret: string | null }} GiteaConfig
 */

/**
 * Get the setting keys of a provider.
 * @param {string} id Provider ID, e.g. `gitea`.
 * @returns {{ connection: string, editorPassword: string, viewerPassword: string,
 * clientSecret: string }} Keys.
 */
export const getSettingKeys = (id) => ({
  connection: `${id}_connection`,
  editorPassword: `${id}_editor_password`,
  viewerPassword: `${id}_viewer_password`,
  clientSecret: `${id}_oauth_client_secret`,
});

/**
 * Get the storage of a provider’s connection.
 * @param {string} id Provider ID.
 * @returns {ReturnType<typeof createConnectionStore>} Storage.
 */
const getStore = (id) => {
  const keys = getSettingKeys(id);

  return createConnectionStore(
    {
      connection: keys.connection,
      editorSecret: keys.editorPassword,
      viewerSecret: keys.viewerPassword,
      clientSecret: keys.clientSecret,
    },
    { editor: 'editorPassword', viewer: 'viewerPassword' },
  );
};

/**
 * Get the connection, without its secrets.
 * @param {Database} db Database.
 * @param {string} id Provider ID.
 * @returns {Promise<GiteaConnectionInfo | undefined>} Connection, if it’s set up.
 */
export const getConnectionInfo = (db, id) =>
  /** @type {Promise<GiteaConnectionInfo | undefined>} */ (getStore(id).getInfo(db));

/**
 * Get the connection with its secrets.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} id Provider ID.
 * @returns {Promise<GiteaConfig | null>} Connection, if it’s set up and its secrets can be
 * decrypted.
 */
export const getConnectionConfig = (db, keys, id) =>
  /** @type {Promise<GiteaConfig | null>} */ (getStore(id).getConfig(db, keys));

/**
 * Save the connection and its secrets.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} id Provider ID.
 * @param {GiteaConfig} config Connection.
 * @param {{ actorId?: string | null }} [options] Options.
 * @returns {Promise<void>}
 */
export const saveConnection = (db, keys, id, config, options) =>
  getStore(id).save(db, keys, config, options);
