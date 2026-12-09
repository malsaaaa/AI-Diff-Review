import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewTtlMs } from './../config.js';

const HOUR = 60 * 60 * 1000;

test('reviews are kept 24 hours unless REVIEW_TTL_HOURS says otherwise', () => {
  assert.equal(reviewTtlMs({}), 24 * HOUR);
  assert.equal(reviewTtlMs({ REVIEW_TTL_HOURS: '168' }), 168 * HOUR);
  assert.equal(reviewTtlMs({ REVIEW_TTL_HOURS: '0.5' }), HOUR / 2);
});

test('a bad REVIEW_TTL_HOURS falls back to 24 hours', () => {
  for (const bad of ['', 'abc', '0', '-5', 'Infinity', 'NaN']) {
    assert.equal(reviewTtlMs({ REVIEW_TTL_HOURS: bad }), 24 * HOUR, `value "${bad}"`);
  }
});
