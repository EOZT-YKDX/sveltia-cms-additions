import { describe, expect, test } from 'vitest';

import { getTestDatabase } from '../../test/helpers.js';

import { createSchemaGate, migrate } from './migrate.js';

const db = getTestDatabase('migrate');

const migrations = [
  { version: 1, name: 'one', statements: ['CREATE TABLE one (id INTEGER PRIMARY KEY)'] },
  { version: 2, name: 'two', statements: ['CREATE TABLE two (id INTEGER PRIMARY KEY)'] },
];

describe('migrate()', () => {
  test('applies pending migrations once, in order', async () => {
    await expect(migrate(db, migrations.slice(0, 1))).resolves.toBe(1);
    await expect(migrate(db, migrations)).resolves.toBe(2);
    await expect(migrate(db, migrations)).resolves.toBe(2);

    const versions = await db.all('SELECT version, name FROM schema_version ORDER BY version');

    expect(versions).toEqual([
      { version: 1, name: 'one' },
      { version: 2, name: 'two' },
    ]);
  });

  test('applies nothing of a migration that fails', async () => {
    const broken = {
      version: 3,
      name: 'broken',
      statements: ['CREATE TABLE three (id INTEGER PRIMARY KEY)', 'NOT SQL'],
    };

    await expect(migrate(db, [...migrations, broken])).rejects.toThrow();
    await expect(
      db.first("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'three'"),
    ).resolves.toBeNull();
    await expect(migrate(db, migrations)).resolves.toBe(2);
  });
});

describe('createSchemaGate()', () => {
  const latest = [{ version: 1, name: 'one', statements: [] }];

  test('migrates once for concurrent callers, and again after a reset', async () => {
    let runs = 0;
    const runner = getTestDatabase('schema-gate');
    const gate = createSchemaGate(
      () => {
        runs += 1;

        return runner;
      },
      latest,
      1,
    );

    await Promise.all([gate.ensure(), gate.ensure()]);
    await gate.ensure();
    expect(runs).toBe(1);

    gate.reset();
    await gate.ensure();
    expect(runs).toBe(2);
  });

  test('tries a failed run again on the next call', async () => {
    const gate = createSchemaGate(() => getTestDatabase('schema-gate-failing'), latest, 2);

    await expect(gate.ensure()).rejects.toThrow('Database schema is at version 1, not 2.');
    await expect(gate.ensure()).rejects.toThrow('not 2');
  });

  test('keeps a newer run when a run started before a reset fails', async () => {
    /**
     * Make the first run fail.
     * @type {(reason: Error) => void}
     */
    let failFirst = () => {};
    const first = new Promise((_resolve, reject) => {
      failFirst = reject;
    });
    let calls = 0;
    const runner = getTestDatabase('schema-gate-reset');
    const gate = createSchemaGate(
      () => {
        calls += 1;

        // The first run never gets past creating the version table
        return calls === 1 ? { ...runner, run: () => first } : runner;
      },
      latest,
      1,
    );
    const stale = gate.ensure();

    gate.reset();

    const current = gate.ensure();

    failFirst(new Error('storage reset'));
    await expect(stale).rejects.toThrow('storage reset');
    await current;
    // The newer run is still the one shared, so no third run starts
    expect(gate.ensure()).toBe(current);
    expect(calls).toBe(2);
  });
});
