import { createSqlRunner } from '../sql-runner.js';

/**
 * @import { SqlRunner } from '../../types.js';
 */

/**
 * Get what the last statement run on the SQLite storage of a Durable Object did.
 * @param {SqlStorage} sql Storage.
 * @returns {{ changes: number, lastInsertId: number }} Count of the rows it changed, and the row ID
 * of the last row inserted.
 */
export const getLastChanges = (sql) => {
  const { changes, id } = sql.exec('SELECT changes() AS changes, last_insert_rowid() AS id').one();

  return { changes: Number(changes), lastInsertId: Number(id) };
};

/**
 * Run SQL written for SQLite on the storage of a Durable Object, for the migrations and the tests.
 * @param {DurableObjectStorage} storage Storage of the Durable Object.
 * @returns {SqlRunner} Runner.
 */
export const createSqlStorageRunner = (storage) =>
  createSqlRunner({
    /**
     * Run a statement, reading its cursor to the end, so it has run in full.
     * @param {string} query SQL.
     * @param {any[]} params Parameters.
     * @returns {any[]} Rows.
     */
    exec: (query, params) => storage.sql.exec(query, ...params).toArray(),
    /**
     * Count the rows the last statement changed.
     * @returns {number} Count.
     */
    changes: () => getLastChanges(storage.sql).changes,
    /**
     * Run a callback atomically.
     * @param {() => void} callback Callback.
     */
    transaction: (callback) => {
      storage.transactionSync(callback);
    },
  });
