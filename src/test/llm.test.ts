import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { runLlmRules } from './../llm-provider.js';

// Gemini is stubbed through global fetch, so these tests need no API key and no network.
const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,3 @@\n+const a = 1;\n+eval(a);\n+const q = "SELECT * FROM t WHERE id=" + id;\n';

const finding = (over: object = {}) => ({
  ruleId: 'LLM-SEC-001', path: 'src/a.ts', line: 2, severity: 'critical', category: 'security', title: 't', evidence: '+eval(a);', ...over,
});
const ok = (findings: object[]) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(findings) }] } }] }), { status: 200 });

const realFetch = globalThis.fetch;
const realKey = process.env.GEMINI_API_KEY;
let calls: { url: string; init: RequestInit }[] = [];

// Each queued responder answers one call; the last one repeats.
function stubFetch(...responders: (() => Promise<Response>)[]) {
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return responders[Math.min(calls.length - 1, responders.length - 1)]();
  }) as typeof fetch;
}

beforeEach(() => {
  process.env.GEMINI_API_KEY = 'fake-test-key';
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = realKey;
});

test('fails clearly when no API key is configured', async () => {
  delete process.env.GEMINI_API_KEY;
  stubFetch(async () => ok([]));
  await assert.rejects(runLlmRules(DIFF), /GEMINI_API_KEY/);
  assert.equal(calls.length, 0);
});

test('sends the key in a header, never in the URL, with a timeout signal', async () => {
  stubFetch(async () => ok([finding()]));
  await runLlmRules(DIFF);
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'fake-test-key');
  assert.ok(!calls[0].url.includes('fake-test-key'));
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('puts instructions in systemInstruction and wraps the diff in matching boundary markers', async () => {
  stubFetch(async () => ok([]));
  await runLlmRules(DIFF);
  const body = JSON.parse(String(calls[0].init.body));
  assert.match(body.systemInstruction.parts[0].text, /untrusted/);
  const user: string = body.contents[0].parts[0].text;
  assert.match(user, /^<<<(DIFF-[0-9a-f-]+)>>>\n[\s\S]*\n<<<END-\1>>>$/);
  assert.ok(user.includes('eval(a);'));
  // The model is told the exact markers, so the diff cannot close its own fence.
  const marker = user.match(/^<<<(DIFF-[0-9a-f-]+)>>>/)![1];
  assert.ok(body.systemInstruction.parts[0].text.includes(marker));
});

test('keeps correct findings, fixes wrong line numbers and drops hallucinated ones', async () => {
  stubFetch(async () =>
    ok([
      finding(),
      finding({ ruleId: 'LLM-SQL-001', line: 99, evidence: '+const q = "SELECT * FROM t WHERE id=" + id;' }),
      finding({ ruleId: 'LLM-HALL-001', evidence: '+exec(userInput);' }),
    ])
  );
  const out = await runLlmRules(DIFF);
  assert.deepEqual(out.map((f) => `${f.ruleId}@${f.line}`), ['LLM-SEC-001@2', 'LLM-SQL-001@3']);
  assert.equal(out[1].id, 'LLM-SQL-001:src/a.ts:3');
});

test('caps the result at maxFindings', async () => {
  stubFetch(async () => ok([finding(), finding({ ruleId: 'LLM-SQL-001', line: 3, evidence: '+const q = "SELECT * FROM t WHERE id=" + id;' })]));
  assert.equal((await runLlmRules(DIFF, 1)).length, 1);
});

test('retries once after a 5xx', async () => {
  stubFetch(async () => new Response('boom', { status: 500 }), async () => ok([finding()]));
  assert.equal((await runLlmRules(DIFF)).length, 1);
  assert.equal(calls.length, 2);
});

test('retries once after a network error', async () => {
  stubFetch(async () => { throw new TypeError('fetch failed'); }, async () => ok([finding()]));
  assert.equal((await runLlmRules(DIFF)).length, 1);
  assert.equal(calls.length, 2);
});

test('retries once after a timeout abort', async () => {
  stubFetch(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, async () => ok([finding()]));
  assert.equal((await runLlmRules(DIFF)).length, 1);
  assert.equal(calls.length, 2);
});

test('gives up after two attempts on a persistent 429', async () => {
  stubFetch(async () => new Response('slow down', { status: 429 }));
  await assert.rejects(runLlmRules(DIFF), /LLM service error: Gemini API returned HTTP 429/);
  assert.equal(calls.length, 2);
});

test('does not retry a 4xx other than 429', async () => {
  stubFetch(async () => new Response('bad request', { status: 400 }));
  await assert.rejects(runLlmRules(DIFF), /HTTP 400/);
  assert.equal(calls.length, 1);
});

test('rejects an empty candidate and a non-array answer', async () => {
  stubFetch(async () => new Response(JSON.stringify({ candidates: [] }), { status: 200 }));
  await assert.rejects(runLlmRules(DIFF), /empty or invalid/);
  stubFetch(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] }), { status: 200 }));
  await assert.rejects(runLlmRules(DIFF), /valid array/);
});
