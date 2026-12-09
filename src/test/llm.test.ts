import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { runLlmRules } from './../llm-provider.js';

// The chat completions API is stubbed through global fetch, so these tests need no API key and no network.
const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,3 @@\n+const a = 1;\n+eval(a);\n+const q = "SELECT * FROM t WHERE id=" + id;\n';

const finding = (over: object = {}) => ({
  ruleId: 'LLM-SEC-001', path: 'src/a.ts', line: 2, severity: 'critical', category: 'security', title: 't', evidence: '+eval(a);', ...over,
});
const reply = (content: unknown) =>
  new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), { status: 200 });
const ok = (findings: object[]) => reply({ findings });

const ENV = ['LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'LLM_RETRY_BASE_MS'] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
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
  for (const k of ENV) saved[k] = process.env[k];
  process.env.LLM_API_KEY = 'fake-test-key';
  delete process.env.LLM_BASE_URL;
  delete process.env.LLM_MODEL;
  process.env.LLM_RETRY_BASE_MS = '0'; // no real backoff in tests; Retry-After is tested separately
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test('fails clearly when no API key is configured', async () => {
  delete process.env.LLM_API_KEY;
  stubFetch(async () => ok([]));
  await assert.rejects(runLlmRules(DIFF), /LLM_API_KEY/);
  assert.equal(calls.length, 0);
});

test('calls the default endpoint with a bearer key, JSON mode and a timeout signal', async () => {
  stubFetch(async () => ok([finding()]));
  await runLlmRules(DIFF);
  const headers = calls[0].init.headers as Record<string, string>;
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(headers.Authorization, 'Bearer fake-test-key');
  assert.ok(!calls[0].url.includes('fake-test-key'));
  assert.equal(body.model, 'openai/gpt-oss-20b');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.max_tokens, 4096);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('asks the model for a suggestion and passes it through as one tidy line', async () => {
  stubFetch(async () => ok([finding({ suggestion: '  Remove eval.\n  Call the function directly.  ' })]));
  const [f] = await runLlmRules(DIFF);
  assert.match(JSON.parse(String(calls[0].init.body)).messages[0].content, /"suggestion"/);
  assert.equal(f.suggestion, 'Remove eval. Call the function directly.');
});

test('caps a long suggestion and leaves the field out when it is missing, empty or not text', async () => {
  stubFetch(async () => ok([
    finding({ suggestion: 'x'.repeat(1000) }),
    finding({ ruleId: 'LLM-SQL-001', line: 3, evidence: '+const q = "SELECT * FROM t WHERE id=" + id;', suggestion: '   ' }),
    finding({ ruleId: 'LLM-SEC-002', suggestion: { text: 'not a string' } }),
    finding({ ruleId: 'LLM-SEC-003' }),
  ]));
  const out = await runLlmRules(DIFF);
  const by = (id: string) => out.find((f) => f.ruleId === id)!;
  assert.equal(by('LLM-SEC-001').suggestion!.length, 300);
  for (const id of ['LLM-SQL-001', 'LLM-SEC-002', 'LLM-SEC-003']) assert.equal('suggestion' in by(id), false, id);
});

test('asks for suggested code and keeps it, with line breaks, when the model gives some', async () => {
  stubFetch(async () => ok([finding({ suggestedCode: 'const data = JSON.parse(a);\nuse(data);' })]));
  const [f] = await runLlmRules(DIFF);
  assert.match(JSON.parse(String(calls[0].init.body)).messages[0].content, /"suggestedCode"/);
  assert.equal(f.suggestedCode, 'const data = JSON.parse(a);\nuse(data);');
});

test('strips markdown fences from suggested code and caps it at 6 lines', async () => {
  const many = Array.from({ length: 10 }, (_, i) => `line${i}();`).join('\n');
  stubFetch(async () => ok([
    finding({ suggestedCode: '```ts\nfixed(a);\n```' }),
    finding({ ruleId: 'LLM-SQL-001', line: 3, evidence: '+const q = "SELECT * FROM t WHERE id=" + id;', suggestedCode: many }),
  ]));
  const out = await runLlmRules(DIFF);
  assert.equal(out.find((f) => f.ruleId === 'LLM-SEC-001')!.suggestedCode, 'fixed(a);');
  assert.equal(out.find((f) => f.ruleId === 'LLM-SQL-001')!.suggestedCode, many.split('\n').slice(0, 6).join('\n'));
});

test('leaves suggested code out when it is missing, blank or not text', async () => {
  stubFetch(async () => ok([
    finding({ suggestedCode: '  \n  ' }),
    finding({ ruleId: 'LLM-SEC-002', suggestedCode: 42 }),
    finding({ ruleId: 'LLM-SEC-003' }),
  ]));
  for (const f of await runLlmRules(DIFF)) assert.equal('suggestedCode' in f, false, f.ruleId);
});

test('honors LLM_BASE_URL and LLM_MODEL', async () => {
  process.env.LLM_BASE_URL = 'https://api.example.com/v1/';
  process.env.LLM_MODEL = 'some-model';
  stubFetch(async () => ok([]));
  await runLlmRules(DIFF);
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(JSON.parse(String(calls[0].init.body)).model, 'some-model');
});

test('puts instructions in the system message and wraps the diff in matching boundary markers', async () => {
  stubFetch(async () => ok([]));
  await runLlmRules(DIFF);
  const { messages } = JSON.parse(String(calls[0].init.body));
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /untrusted/);
  assert.match(messages[0].content, /JSON/);
  // Noise-reduction guidance: no findings that need code outside the diff, no style nits, a severity guide.
  assert.match(messages[0].content, /outside the diff/);
  assert.match(messages[0].content, /style or formatting nits/);
  assert.match(messages[0].content, /Severity guide/);
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /^<<<(DIFF-[0-9a-f-]+)>>>\n[\s\S]*\n<<<END-\1>>>$/);
  assert.ok(messages[1].content.includes('eval(a);'));
  // The model is told the exact markers, so the diff cannot close its own fence.
  const marker = messages[1].content.match(/^<<<(DIFF-[0-9a-f-]+)>>>/)![1];
  assert.ok(messages[0].content.includes(marker));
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

test('also accepts a bare array of findings', async () => {
  stubFetch(async () => reply([finding()]));
  assert.equal((await runLlmRules(DIFF)).length, 1);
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

test('waits for Retry-After before retrying a 429', async () => {
  stubFetch(async () => new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }), async () => ok([finding()]));
  const t0 = Date.now();
  assert.equal((await runLlmRules(DIFF)).length, 1);
  assert.ok(Date.now() - t0 >= 900, 'should have waited about a second');
});

test('keeps retrying through rate limits and server errors, up to four attempts', async () => {
  stubFetch(
    async () => new Response('slow down', { status: 429 }),
    async () => new Response('slow down', { status: 429 }),
    async () => new Response('boom', { status: 503 }),
    async () => ok([finding()])
  );
  assert.equal((await runLlmRules(DIFF)).length, 1);
  assert.equal(calls.length, 4);
});

test('retries the empty-reply 400 (json_validate_failed) that some hosts return', async () => {
  stubFetch(async () => new Response('{"error":{"code":"json_validate_failed"}}', { status: 400 }), async () => ok([finding()]));
  assert.equal((await runLlmRules(DIFF)).length, 1);
  assert.equal(calls.length, 2);
});

test('fails at once on a daily token limit instead of retrying', async () => {
  stubFetch(async () => new Response('{"error":{"message":"Rate limit reached ... on tokens per day (TPD): Limit 200000, Used 199481"}}', { status: 429 }));
  await assert.rejects(runLlmRules(DIFF), /LLM service error: LLM API returned HTTP 429.*tokens per day/);
  assert.equal(calls.length, 1);
});

test('fails at once when Retry-After is longer than the 60s cap', async () => {
  stubFetch(async () => new Response('slow down', { status: 429, headers: { 'retry-after': '3600' } }));
  await assert.rejects(runLlmRules(DIFF), /HTTP 429/);
  assert.equal(calls.length, 1);
});

test('gives up after four attempts on a persistent 429', async () => {
  stubFetch(async () => new Response('slow down', { status: 429 }));
  await assert.rejects(runLlmRules(DIFF), /LLM service error: LLM API returned HTTP 429/);
  assert.equal(calls.length, 4);
});

test('reports the network error when every attempt fails to connect', async () => {
  stubFetch(async () => { throw new TypeError('connect ECONNREFUSED'); });
  await assert.rejects(runLlmRules(DIFF), /LLM service error: LLM API request failed: connect ECONNREFUSED/);
  assert.equal(calls.length, 4);
});

test('does not retry a 4xx other than 429', async () => {
  stubFetch(async () => new Response('bad request', { status: 400 }));
  await assert.rejects(runLlmRules(DIFF), /HTTP 400/);
  assert.equal(calls.length, 1);
});

test('rejects an empty reply and a non-array answer', async () => {
  stubFetch(async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }));
  await assert.rejects(runLlmRules(DIFF), /empty or invalid/);
  stubFetch(async () => reply('{"a":1}'));
  await assert.rejects(runLlmRules(DIFF), /valid array/);
});
