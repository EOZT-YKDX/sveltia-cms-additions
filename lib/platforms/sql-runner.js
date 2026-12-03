/**
 * @import { SqlRunner, SqlValue } from '../types.js';
 */

/**
 * Run SQL written for SQLite on a platform’s synchronous SQLite database, for the migrations and
 * the tests. The runner is asynchronous, like the migrations expect.
 * @param {object} args Arguments.
 * @param {(query: string, params: SqlValue[]) => any[]} args.exec Function that runs a statement
 * in full and returns its rows.
 * @param {() => number} args.changes Function that counts the rows the last statement changed.
 * SQLite counts the rows it changed, which unlike the rows written leaves out index updates.
 * @param {(callback: () => void) => void} args.transaction Function that runs a callback
 * atomically.
 * @returns {SqlRunner} Runner.
 */
export const createSqlRunner = ({ exec, changes, transaction }) => ({
  /**
   * Run a query and return all rows.
   * @param {string} query SQL.
   * @param {SqlValue[]} [params] Parameters.
   * @returns {Promise<any[]>} Rows.
   */
  all: async (query, params = []) => exec(query, params),
  /**
   * Run a query and return the first row.
   * @param {string} query SQL.
   * @param {SqlValue[]} [params] Parameters.
   * @returns {Promise<any>} Row, or `null`.
   */
  first: async (query, params = []) => exec(query, params)[0] ?? null,
  /**
   * Run a statement that changes data.
   * @param {string} query SQL.
   * @param {SqlValue[]} [params] Parameters.
   * @returns {Promise<{ changes: number }>} Result.
   */
  run: async (query, params = []) => {
    exec(query, params);

    return { changes: changes() };
  },
  /**
   * Run several statements atomically.
   * @param {{ sql: string, params?: SqlValue[] }[]} statements Statements.
   * @returns {Promise<void>}
   */
  batch: async (statements) => {
    transaction(() => {
      statements.forEach(({ sql: query, params = [] }) => exec(query, params));
    });
  },
});
