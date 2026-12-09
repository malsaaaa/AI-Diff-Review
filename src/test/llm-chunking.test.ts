import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, ChildProcess } from 'node:child_process';
import { AddressInfo } from 'node:net';

// Runs the compiled server (so `npm run build` first) against a fake OpenAI-compatible API.
// Files named bad*.ts always get a 500 from the fake, everything else gets one eval finding.
const TOKEN = 'chunk-test-token';
const PORT = 3002;
const BASE = `http://127.0.0.1:${PORT}`;

let fake: http.Server;
let server: ChildProcess;
let tmp: string;
let llmCalls = 0;
let flakyHits = 0;

const fileDiff = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1 @@\n+eval(x);\n`;

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      llmCalls++;
      const user: string = JSON.parse(raw).messages[1].content;
      const file = user.match(/\+\+\+ b\/(\S+)/)?.[1] ?? 'unknown';
      if (file.startsWith('daily')) {
        res.statusCode = 429;
        res.end('{"error":{"message":"Rate limit reached on tokens per day (TPD): Limit 200000, Used 199999"}}');
        return;
      }
      // flaky*.ts fails its first four requests (one whole retry round), then recovers
      if (file.startsWith('bad') || (file.startsWith('flaky') && flakyHits++ < 4)) {
        res.statusCode = 500;
        res.end('boom');
        return;
      }
      const findings = [{ ruleId: 'LLM-SEC-001', path: file, line: 1, severity: 'high', category: 'security', title: 'eval', evidence: '+eval(x);' }];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings }) } }] }));
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakePort = (fake.address() as AddressInfo).port;

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-chunking-')); // own cwd, so its data-store.json is separate
  server = fork(path.join(process.cwd(), 'dist/index.js'), [], {
    cwd: tmp,
    silent: true,
    env: {
      ...process.env,
      PORT: String(PORT),
      AUTH_BEARER_TOKEN: TOKEN,
      LLM_API_KEY: 'fake-key',
      LLM_BASE_URL: `http://127.0.0.1:${fakePort}`,
      LLM_CHUNK_BYTES: '100', // one tiny file per chunk
      LLM_RETRY_BASE_MS: '0',
    },
  });
  server.stdout?.resume();
  server.stderr?.resume();

  for (let i = 0; i < 50; i++) {
    if (await fetch(`${BASE}/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start (run npm run build first)');
});

after(() => {
  server?.kill();
  fake?.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // the killed server may still hold the file for a moment; the OS temp dir is cleaned eventually
  }
});

async function review(diff: string) {
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const { jobId } = await (await fetch(`${BASE}/v1/reviews`, { method: 'POST', headers, body: JSON.stringify({ diff, options: { provider: 'llm' } }) })).json();
  for (let i = 0; i < 100; i++) {
    const job = await (await fetch(`${BASE}/v1/reviews/${jobId}`, { headers })).json();
    if (job.status === 'done' || job.status === 'failed') return job;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('job did not finish');
}

const PARTIAL = fileDiff('bad.ts') + fileDiff('good1.ts') + fileDiff('good2.ts');

test('LLM diffs are split into small chunks, and one failed chunk keeps the other findings', async () => {
  const job = await review(PARTIAL);
  assert.equal(job.status, 'done');
  assert.equal(job.usage.chunks, 3);
  assert.equal(job.usage.failedChunks, 1);
  assert.deepEqual(job.findings.map((f: { path: string }) => f.path), ['good1.ts', 'good2.ts']);
});

test('a chunk that fails the first pass gets a second pass, and a recovered review is complete', async () => {
  const job = await review(fileDiff('flaky.ts') + fileDiff('good5.ts'));
  assert.equal(job.status, 'done');
  assert.equal(job.usage.chunks, 2);
  assert.equal(job.usage.failedChunks, undefined);
  assert.deepEqual(job.findings.map((f: { path: string }) => f.path), ['flaky.ts', 'good5.ts']);
});

test('a partial review is never served from the cache', async () => {
  const job = await review(PARTIAL);
  assert.equal(job.usage.cacheHit, false);
  assert.equal(job.usage.failedChunks, 1);
});

test('the job fails when every chunk fails', async () => {
  const job = await review(fileDiff('bad1.ts'));
  assert.equal(job.status, 'failed');
  assert.match(job.error.message, /HTTP 500/);
});

test('a daily token limit fails the job quickly with one request per chunk', async () => {
  const before = llmCalls;
  const t0 = Date.now();
  const job = await review(fileDiff('daily1.ts') + fileDiff('daily2.ts') + fileDiff('daily3.ts'));
  assert.equal(job.status, 'failed');
  assert.match(job.error.message, /tokens per day/);
  assert.equal(llmCalls - before, 3, 'one attempt per chunk, no retries and no second pass');
  assert.ok(Date.now() - t0 < 5000);
});

test('a complete review is cached and the repeat makes no LLM calls', async () => {
  const diff = fileDiff('good3.ts') + fileDiff('good4.ts');
  const first = await review(diff);
  assert.equal(first.usage.failedChunks, undefined);
  const before = llmCalls;
  const second = await review(diff);
  assert.equal(second.usage.cacheHit, true);
  assert.equal(llmCalls, before);
});
