import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiQuota, isTrusted, mayUseService, openSignIn } from './../access.js';
import { hashKey, looksLikeKey, newKey } from './../api-keys.js';

const HOUR = 60 * 60 * 1000;

test('a named allowlist lets only those people in, ignoring case; "*" lets everyone in', () => {
  const named = { GITHUB_ALLOWED_USERS: 'Octo, someone-else' };
  assert.equal(mayUseService('octo', named), true);
  assert.equal(mayUseService('OCTO', named), true);
  assert.equal(mayUseService('stranger', named), false);
  assert.equal(openSignIn(named), false);
  assert.equal(mayUseService('stranger', { GITHUB_ALLOWED_USERS: '*' }), true);
  assert.equal(openSignIn({ GITHUB_ALLOWED_USERS: '*' }), true);
  assert.equal(mayUseService('anyone', {}), false, 'with no allowlist nobody signs in');
});

test('everyone on a named allowlist is trusted with the AI model; when sign-in is open only AI_MODEL_USERS are', () => {
  assert.equal(isTrusted('octo', { GITHUB_ALLOWED_USERS: 'octo' }), true);
  assert.equal(isTrusted('newbie', { GITHUB_ALLOWED_USERS: 'octo' }), false);
  assert.equal(isTrusted('octo', { GITHUB_ALLOWED_USERS: '*' }), false);
  assert.equal(isTrusted('Octo', { GITHUB_ALLOWED_USERS: '*', AI_MODEL_USERS: 'octo, sam' }), true);
});

test('an untrusted person gets 3 AI-model reviews a day by default, then is told when to come back', () => {
  const q = new AiQuota();
  const env = { GITHUB_ALLOWED_USERS: '*' };
  const t0 = 1_000_000_000;
  assert.deepEqual(q.status('newbie', env, t0), { unlimited: false, limit: 3, remaining: 3 });
  for (let i = 0; i < 3; i++) assert.equal(q.take('newbie', env, t0 + i * HOUR).ok, true);
  assert.equal(q.status('newbie', env, t0 + 3 * HOUR).remaining, 0);
  const no = q.take('newbie', env, t0 + 3 * HOUR);
  assert.equal(no.ok, false);
  if (!no.ok) {
    assert.equal(no.reason, 'person');
    assert.equal(no.retryAfterSeconds, 21 * 3600, 'the first review leaves the 24-hour window 21 hours from now');
  }
  assert.equal(q.take('newbie', env, t0 + 24 * HOUR).ok, true, 'a day later the first one has expired');
});

test('people are counted separately, case does not matter, and trusted people are never limited', () => {
  const q = new AiQuota();
  const env = { GITHUB_ALLOWED_USERS: '*', AI_MODEL_USERS: 'boss', AI_MODEL_DAILY_LIMIT: '1' };
  assert.equal(q.take('Newbie', env).ok, true);
  assert.equal(q.take('newbie', env).ok, false);
  assert.equal(q.take('other', env).ok, true);
  for (let i = 0; i < 20; i++) assert.equal(q.take('boss', env).ok, true);
  assert.deepEqual(q.status('boss', env), { unlimited: true });
});

test('the daily total for everyone stops the AI model even for someone who has not used theirs', () => {
  const q = new AiQuota();
  const env = { GITHUB_ALLOWED_USERS: '*', AI_MODEL_DAILY_LIMIT: '5', AI_MODEL_DAILY_TOTAL: '2' };
  assert.equal(q.take('a', env).ok, true);
  assert.equal(q.take('b', env).ok, true);
  const no = q.take('c', env);
  assert.equal(no.ok, false);
  if (!no.ok) assert.equal(no.reason, 'everyone');
  assert.equal(q.status('c', env).remaining, 0);
});

test('a limit of 0 turns the AI model off for untrusted people, and a bad value falls back to the default', () => {
  const q = new AiQuota();
  assert.equal(q.take('a', { GITHUB_ALLOWED_USERS: '*', AI_MODEL_DAILY_LIMIT: '0' }).ok, false);
  assert.equal(q.status('a', { GITHUB_ALLOWED_USERS: '*', AI_MODEL_DAILY_LIMIT: 'lots' }).limit, 3);
});

test('API keys look like dr_ plus 32 characters, are random, and only their hash is kept', () => {
  const a = newKey();
  const b = newKey();
  assert.match(a.token, /^dr_[\w-]{32}$/);
  assert.equal(looksLikeKey(a.token), true);
  assert.notEqual(a.token, b.token);
  assert.equal(a.hash, hashKey(a.token));
  assert.notEqual(a.hash, a.token);
  assert.equal(a.prefix, a.token.slice(0, 8));
});

test('ordinary bearer tokens are not mistaken for API keys', () => {
  for (const t of ['', 'shot-test-token', 'dr_', 'dr_short', `dr_${'x'.repeat(40)}`, `xx_${'a'.repeat(32)}`]) assert.equal(looksLikeKey(t), false, t);
});
