/**
 * Small helpers the storage modules share to build their queries and read what they return.
 * @import { DeleteResult, Expression, ExpressionBuilder, UpdateResult } from 'kysely';
 */

/**
 * Read the count a `COUNT(*) AS count` query returned, which some drivers give as a string or a
 * bigint.
 * @param {{ count?: string | number | bigint } | undefined} row Row.
 * @returns {number} Count, `0` without a row.
 */
export const toCount = (row) => Number(row?.count ?? 0);

/**
 * Read a number a query may return as `NULL`, e.g. the `MIN()` of no rows.
 * @param {unknown} value Value.
 * @returns {number | null} Number, or `null`.
 */
export const toNullableNumber = (value) => (value == null ? null : Number(value));

/**
 * Check whether an update or a deletion changed any row.
 * @param {UpdateResult | DeleteResult} result Result.
 * @returns {boolean} Result.
 */
export const changed = (result) =>
  Number('numUpdatedRows' in result ? result.numUpdatedRows : result.numDeletedRows) > 0;

/**
 * Set columns of an upsert to the values of the row that couldn’t be inserted (`excluded`).
 * @param {ExpressionBuilder<any, any>} eb Expression builder of the conflict.
 * @param {string[]} columns Column names.
 * @returns {Record<string, Expression<any>>} Values to set, by column.
 */
export const excludedSet = (eb, columns) =>
  Object.fromEntries(columns.map((column) => [column, eb.ref(`excluded.${column}`)]));
