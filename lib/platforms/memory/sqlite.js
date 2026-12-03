import { SqliteDialect } from 'kysely';

import { createSqlRunner } from '../sql-runner.js';

/**
 * Node’s built-in SQLite (`node:sqlite`), as Kysely and the migrations take it.
 * @import { DatabaseSync } from 'node:sqlite';
 * @import { Dialect } from 'kysely';
 * @import { SqlRunner, SqlValue } from '../../types.js';
 */

/**
 * Create a Kysely dialect over a `node:sqlite` database, which Kysely’s SQLite dialect takes once
 * it looks like `better-sqlite3`.
 * @param {DatabaseSync} database Database.
 * @returns {Dialect} Dialect.
 */
export const createNodeSqliteDialect = (database) =>
  new SqliteDialect({
    database: {
      /**
       * Prepare a statement.
       * @param {string} sql SQL.
       * @returns {any} Statement.
       */
      prepare: (sql) => {
        const statement = database.prepare(sql);

        return {
          reader: statement.columns().length > 0,
          /**
           * Run a query and return all rows.
           * @param {SqlValue[]} params Parameters.
           * @returns {unknown[]} Rows.
           */
          all: (params) => statement.all(.../** @type {any[]} */ (params)),
          /**
           * Run a statement.
           * @param {SqlValue[]} params Parameters.
           * @returns {{ changes: number | bigint, lastInsertRowid: number | bigint }} Result.
           */
          run: (params) => statement.run(.../** @type {any[]} */ (params)),
          /**
           * Run a query and iterate over its rows.
           * @param {SqlValue[]} params Parameters.
           * @returns {IterableIterator<unknown>} Rows.
           */
          iterate: (params) => statement.iterate(.../** @type {any[]} */ (params)),
        };
      },
      /**
       * Close the database.
       * @returns {void}
       */
      close: () => database.close(),
    },
  });

/**
 * Run SQL written for SQLite on a `node:sqlite` database, for the migrations and the tests.
 * @param {DatabaseSync} database Database.
 * @returns {SqlRunner} Runner.
 */
export const createNodeSqliteRunner = (database) =>
  createSqlRunner({
    /**
     * Run a statement and return its rows.
     * @param {string} sql SQL.
     * @param {SqlValue[]} params Parameters.
     * @returns {any[]} Rows.
     */
    exec: (sql, params) => database.prepare(sql).all(.../** @type {any[]} */ (params)),
    /**
     * Count the rows the last statement changed.
     * @returns {number} Count.
     */
    changes: () => Number(database.prepare('SELECT changes() AS changes').get()?.changes),
    /**
     * Run a callback in a transaction.
     * @param {() => void} callback Callback.
     * @throws {Error} If the callback fails, once the transaction is rolled back.
     */
    transaction: (callback) => {
      database.exec('BEGIN');

      try {
        callback();
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  });
