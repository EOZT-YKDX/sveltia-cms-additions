import { afterEach, describe, expect, test, vi } from 'vitest';

import { createEmailCode } from './flows.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createEmailCode', () => {
  test('creates 8 digits', () => {
    expect(createEmailCode()).toMatch(/^\d{8}$/);
  });

  test('keeps leading zeros', () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
      /** @type {Uint32Array} */ (array).set([42]);

      return array;
    });

    expect(createEmailCode()).toBe('00000042');
  });

  test('skips the values that would make some codes likelier than others', () => {
    const values = [2 ** 32 - 1, 4_200_000_000, 123_456_789];

    vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
      /** @type {Uint32Array} */ (array).set([/** @type {number} */ (values.shift())]);

      return array;
    });

    // 4,200,000,000 is the largest multiple of 10^8 below 2^32, so it’s skipped too
    expect(createEmailCode()).toBe('23456789');
    expect(values).toEqual([]);
  });
});
