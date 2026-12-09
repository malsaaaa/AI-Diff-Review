import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RedisPersistence } from './../redis-persistence.js';
import { startFakeRedis, FAKE_REDIS_TOKEN } from './fake-redis.js';
import { Job } from './../types.js';

const job = (jobId: string, extra: Partial<Job> = {}): Job => ({
  jobId,
  status: 'done',
  diff: 'diff --git a/f.ts b/f.ts\n+x',
  options: { provider: 'mock', maxFindings: 100 },
  usage: { inputBytes: 10, chunks: 1, cacheHit: false },
  events: [],
  createdAt: 1,
  updatedAt: 2,
  ...extra,
});

const empty = { putJobs: [], delJobs: [], putIdem: [], delIdem: [] };

test('fromEnv needs both the URL and the token', () => {
  assert.equal(RedisPersistence.fromEnv({}), undefined);
  assert.equal(RedisPersistence.fromEnv({ UPSTASH_REDIS_REST_URL: 'https://x' }), undefined);
  assert.equal(RedisPersistence.fromEnv({ UPSTASH_REDIS_REST_TOKEN: 't' }), undefined);
  assert.ok(RedisPersistence.fromEnv({ UPSTASH_REDIS_REST_URL: 'https://x/', UPSTASH_REDIS_REST_TOKEN: 't' }));
});

test('jobs and idempotency keys are written, read back, replaced and deleted', async () => {
  const fake = await startFakeRedis();
  try {
    const db = new RedisPersistence(fake.url, FAKE_REDIS_TOKEN);
    assert.deepEqual(await db.load(), { jobs: {}, idempotencyKeys: {}, apiKeys: {} });

    await db.write({ ...empty, putJobs: [job('a'), job('b')], putIdem: [['key-1', { jobId: 'a', bodyHash: 'h' }]] });
    const loaded = await db.load();
    assert.deepEqual(Object.keys(loaded.jobs).sort(), ['a', 'b']);
    assert.equal(loaded.jobs.a.diff, job('a').diff);
    assert.deepEqual(loaded.idempotencyKeys['key-1'], { jobId: 'a', bodyHash: 'h' });

    await db.write({ ...empty, putJobs: [job('a', { status: 'failed' })], delJobs: ['b'], delIdem: ['key-1'] });
    const after = await db.load();
    assert.deepEqual(Object.keys(after.jobs), ['a']);
    assert.equal(after.jobs.a.status, 'failed');
    assert.deepEqual(after.idempotencyKeys, {});
  } finally {
    fake.close();
  }
});

test('a wrong token or an unavailable database makes write and load throw', async () => {
  const fake = await startFakeRedis();
  try {
    await assert.rejects(new RedisPersistence(fake.url, 'wrong').load(), /401/);
    const db = new RedisPersistence(fake.url, FAKE_REDIS_TOKEN);
    fake.state.failNext = 1;
    await assert.rejects(db.write({ ...empty, putJobs: [job('a')] }), /503/);
    await db.write({ ...empty, putJobs: [job('a')] }); // works again, and repeating a write is harmless
    assert.deepEqual(Object.keys((await db.load()).jobs), ['a']);
  } finally {
    fake.close();
  }
});

test('many jobs are sent in size-limited batches', async () => {
  const fake = await startFakeRedis();
  try {
    const db = new RedisPersistence(fake.url, FAKE_REDIS_TOKEN);
    const big = 'x'.repeat(1_500_000);
    await db.write({ ...empty, putJobs: ['a', 'b', 'c', 'd'].map((id) => job(id, { diff: big })) });
    const sets = fake.requests.flat().filter(([name]) => name === 'HSET');
    assert.ok(sets.length >= 2, 'four 1.5 MB jobs must not go in a single request');
    assert.equal(Object.keys((await db.load()).jobs).length, 4);
  } finally {
    fake.close();
  }
});

test('API keys are written, read back and deleted like jobs', async () => {
  const fake = await startFakeRedis();
  try {
    const db = new RedisPersistence(fake.url, FAKE_REDIS_TOKEN);
    const key = { id: 'k1', login: 'octo', name: 'ci', prefix: 'dr_abcde', hash: 'h'.repeat(64), createdAt: 5 };
    await db.write({ ...empty, putKeys: [key, { ...key, id: 'k2', name: 'other' }] });
    assert.deepEqual((await db.load()).apiKeys.k1, key);
    await db.write({ ...empty, delKeys: ['k1'] });
    assert.deepEqual(Object.keys((await db.load()).apiKeys), ['k2']);
  } finally {
    fake.close();
  }
});
