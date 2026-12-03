import { getSecretSetting, getSetting, setSecretSetting, setSetting } from '../../core/settings.js';

/**
 * Storage of a connection an admin entered, e.g. GitLab’s or Gitea’s: what admins can see in one
 * setting, and its secrets, a credential per role and the OAuth application’s secret, each in an
 * encrypted setting of its own.
 * @import { Database, DataKeys } from '../../types.js';
 */

/**
 * Setting keys of a connection.
 * @typedef {object} ConnectionSettingKeys
 * @property {string} connection What admins can see.
 * @property {string} editorSecret Credential of editors and admins, e.g. a token or a password.
 * @property {string} viewerSecret Credential of viewers.
 * @property {string} clientSecret OAuth application’s secret.
 */

/**
 * Create the storage of a connection.
 * @param {ConnectionSettingKeys} keys Setting keys.
 * @param {{ editor: string, viewer: string }} fields Names of the credentials in the connection,
 * e.g. `editorToken` and `viewerToken`.
 * @returns {{
 * getInfo: (db: Database) => Promise<any>,
 * getConfig: (db: Database, dataKeys: DataKeys) => Promise<any>,
 * save: (db: Database, dataKeys: DataKeys, config: Record<string, any>,
 * options?: { actorId?: string | null }) => Promise<void>,
 * saveSecret: (db: Database, dataKeys: DataKeys, bot: 'editor' | 'viewer', secret: string) =>
 * Promise<void>,
 * }} Storage. Each adapter gives the connection its own type.
 */
export const createConnectionStore = (keys, fields) => {
  /**
   * Get the connection, without its secrets.
   * @param {Database} db Database.
   * @returns {Promise<any>} Connection, if it’s set up.
   */
  const getInfo = (db) => getSetting(db, keys.connection);

  /**
   * Get the connection with its secrets.
   * @param {Database} db Database.
   * @param {DataKeys} dataKeys Keys derived from the data key.
   * @returns {Promise<any>} Connection, if it’s set up and its secrets can be decrypted.
   */
  const getConfig = async (db, dataKeys) => {
    const info = await getInfo(db);

    if (!info) {
      return null;
    }

    const [editorSecret, viewerSecret, clientSecret] = await Promise.all([
      getSecretSetting(db, dataKeys, keys.editorSecret),
      getSecretSetting(db, dataKeys, keys.viewerSecret),
      info.clientId ? getSecretSetting(db, dataKeys, keys.clientSecret) : null,
    ]);

    if (!editorSecret || !viewerSecret) {
      return null;
    }

    return {
      ...info,
      [fields.editor]: editorSecret,
      [fields.viewer]: viewerSecret,
      clientSecret: clientSecret ?? null,
    };
  };

  /**
   * Save the connection and its secrets.
   * @param {Database} db Database.
   * @param {DataKeys} dataKeys Keys derived from the data key.
   * @param {Record<string, any>} config Connection.
   * @param {{ actorId?: string | null }} [options] Options.
   * @returns {Promise<void>}
   */
  const save = async (db, dataKeys, config, { actorId = null } = {}) => {
    const {
      [fields.editor]: editorSecret,
      [fields.viewer]: viewerSecret,
      clientSecret,
      ...info
    } = config;

    await setSecretSetting(db, dataKeys, keys.editorSecret, editorSecret, { actorId });
    await setSecretSetting(db, dataKeys, keys.viewerSecret, viewerSecret, { actorId });

    if (clientSecret) {
      await setSecretSetting(db, dataKeys, keys.clientSecret, clientSecret, { actorId });
    }

    await setSetting(db, keys.connection, info, { actorId });
  };

  /**
   * Save a role’s credential on its own, e.g. a token that was rotated.
   * @param {Database} db Database.
   * @param {DataKeys} dataKeys Keys derived from the data key.
   * @param {'editor' | 'viewer'} bot Role of the credential.
   * @param {string} secret Credential.
   * @returns {Promise<void>}
   */
  const saveSecret = (db, dataKeys, bot, secret) =>
    setSecretSetting(
      db,
      dataKeys,
      bot === 'editor' ? keys.editorSecret : keys.viewerSecret,
      secret,
    );

  return { getInfo, getConfig, save, saveSecret };
};
