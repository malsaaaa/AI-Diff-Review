import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewTtlMs, maxTtlHours, chooseTtlHours, jobTtlMs } from './../config.js';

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

test('an author may choose a lifetime up to the maximum, which is 30 days unless REVIEW_MAX_TTL_HOURS says otherwise', () => {
  assert.equal(maxTtlHours({}), 720);
  assert.equal(chooseTtlHours(168, {}), 168);
  assert.equal(chooseTtlHours(100000, {}), 720);
  assert.equal(chooseTtlHours(100000, { REVIEW_MAX_TTL_HOURS: '48' }), 48);
});

test('no usable choice means the default lifetime, and the maximum is never below the default', () => {
  assert.equal(chooseTtlHours(undefined, {}), 24);
  assert.equal(chooseTtlHours(undefined, { REVIEW_TTL_HOURS: '168' }), 168);
  for (const bad of [0, -3, NaN, Infinity, 'abc', null, {}]) assert.equal(chooseTtlHours(bad, {}), 24, `value ${String(bad)}`);
  assert.equal(maxTtlHours({ REVIEW_TTL_HOURS: '1000', REVIEW_MAX_TTL_HOURS: '48' }), 1000);
});

test('a stored review keeps its own lifetime; an old one without a lifetime gets the default', () => {
  assert.equal(jobTtlMs(168, {}), 168 * HOUR);
  assert.equal(jobTtlMs(undefined, {}), 24 * HOUR);
  assert.equal(jobTtlMs(undefined, { REVIEW_TTL_HOURS: '48' }), 48 * HOUR);
});
