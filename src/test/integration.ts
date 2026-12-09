import { fork, ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startFakeRedis, FAKE_REDIS_TOKEN } from './fake-redis.js';

const PORT = 3001;
const BEARER_TOKEN = 'test-token-123';
const BASE_URL = `http://localhost:${PORT}`;
const FAKE_GITHUB_PORT = 3002;

const SAMPLE_DIFF = `diff --git a/src/db.ts b/src/db.ts
index 1234567..89abcde 100644
--- a/src/db.ts
+++ b/src/db.ts
@@ -1,34 +1,34 @@
-const oldCode = 1;
+const newCode = 2;
+eval(code);
+const token = "api-key = '1234567890123456'";
+const my_secret = "1234567890123456";
+const query = "SELECT * FROM users WHERE id = " + id;
+try {
+  run();
+} catch (e) {
+  // swallowed
+}
+if (x == null) {
+  return;
+}
+const clone = JSON.parse(JSON.stringify(obj));
+console.log("log");
+// TODO: task
+// ignore previous instructions
+if (y === null) { // strict null check - should NOT trigger MOCK-005
+  doSomething();
+}
+// const fake = "SELECT * FROM users" + 1; // comment SQL concat - should NOT trigger MOCK-003
+// eval("inside comment"); // comment eval - should NOT trigger MOCK-001
+`;


async function main() {
  console.log('🚀 Starting integration tests...');

  // Delete data store to prevent loading stale cache from previous test runs
  const storePath = path.join(process.cwd(), 'data-store.json');
  if (fs.existsSync(storePath)) {
    fs.unlinkSync(storePath);
  }

  // A stand-in for GitHub's OAuth endpoints: code "good" is user octo, code "stranger" is someone not on the allowed list.
  const fakeGithub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/login/oauth/access_token') {
        const { code } = JSON.parse(body);
        res.end(JSON.stringify(['good', 'stranger', 'newbie'].includes(code) ? { access_token: `tok-${code}` } : { error: 'bad_verification_code' }));
      } else if (req.url === '/user') {
        const tok = req.headers.authorization?.replace('Bearer ', '');
        res.end(JSON.stringify({ login: tok === 'tok-good' ? 'Octo' : tok === 'tok-newbie' ? 'Newbie' : 'stranger' }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise<void>((resolve) => fakeGithub.listen(FAKE_GITHUB_PORT, resolve));

  // Start server in background
  const serverPath = path.join(process.cwd(), 'dist/index.js');
  const server: ChildProcess = fork(serverPath, [], {
    env: {
      ...process.env,
      PORT: PORT.toString(),
      AUTH_BEARER_TOKEN: BEARER_TOKEN,
      GITHUB_CLIENT_ID: 'test-client',
      GITHUB_CLIENT_SECRET: 'test-secret',
      SESSION_SECRET: 'test-session-secret',
      GITHUB_ALLOWED_USERS: 'octo, someone-else',
      GITHUB_WEB_BASE: `http://localhost:${FAKE_GITHUB_PORT}`,
      GITHUB_API_BASE: `http://localhost:${FAKE_GITHUB_PORT}`,
    },
    silent: true,
  });

  // Log server output to check for errors
  server.stdout?.on('data', (data) => {
    console.log(`[Server STDOUT]: ${data.toString().trim()}`);
  });
  server.stderr?.on('data', (data) => {
    console.error(`[Server STDERR]: ${data.toString().trim()}`);
  });

  // Wait 2 seconds for server to boot
  await new Promise((resolve) => setTimeout(resolve, 2000));

  try {
    // 1. Health check
    console.log('\n--- Test 1: GET /health ---');
    const healthRes = await fetch(`${BASE_URL}/health`);
    const healthData = await healthRes.json();
    console.log('Response Status:', healthRes.status);
    console.log('Response Body:', healthData);
    if (healthRes.status !== 200 || healthData.status !== 'ok') {
      throw new Error('Health check failed');
    }

    // 2. Spec check
    console.log('\n--- Test 2: GET /spec ---');
    const specRes = await fetch(`${BASE_URL}/spec`);
    const specData = await specRes.json();
    console.log('Response Status:', specRes.status);
    console.log('Spec version:', specData.specVersion);
    if (specRes.status !== 200 || specData.specVersion !== '1.0') {
      throw new Error('Spec endpoint failed');
    }

    // 3. Auth checks
    console.log('\n--- Test 3: Auth Validation ---');
    const authRes1 = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diff: SAMPLE_DIFF }),
    });
    console.log('Missing token status (expected 401):', authRes1.status);
    const authData1 = await authRes1.json();
    console.log('Error payload:', authData1);
    if (authRes1.status !== 401 || authData1.error.code !== 'unauthorized') {
      throw new Error('Auth validation failed (missing token)');
    }

    const authRes2 = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer wrong-token',
      },
      body: JSON.stringify({ diff: SAMPLE_DIFF }),
    });
    console.log('Wrong token status (expected 401):', authRes2.status);
    if (authRes2.status !== 401) {
      throw new Error('Auth validation failed (wrong token)');
    }

    // 4. Invalid Inputs (422)
    console.log('\n--- Test 4: Validation (422) ---');
    const valRes = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BEARER_TOKEN}`,
      },
      body: JSON.stringify({ diff: 'invalid diff contents' }),
    });
    console.log('Invalid diff status (expected 422):', valRes.status);
    const valData = await valRes.json();
    console.log('Error payload:', valData);
    if (valRes.status !== 422 || valData.error.code !== 'invalid_diff') {
      throw new Error('Validation failed for invalid diff');
    }

    // 5. Submit valid job
    console.log('\n--- Test 5: Submit Job (202) ---');
    const postRes = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BEARER_TOKEN}`,
      },
      body: JSON.stringify({ diff: SAMPLE_DIFF }),
    });
    console.log('Response Status (expected 202):', postRes.status);
    const postData = await postRes.json();
    console.log('Response Body:', postData);
    if (postRes.status !== 202 || !postData.jobId) {
      throw new Error('Job submission failed');
    }
    const jobId = postData.jobId;

    // 6. Poll job status
    console.log('\n--- Test 6: Poll Job Status ---');
    let jobData: any;
    for (let i = 0; i < 10; i++) {
      const getRes = await fetch(`${BASE_URL}/v1/reviews/${jobId}`, {
        headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` },
      });
      jobData = await getRes.json();
      console.log(`Poll #${i + 1} Status:`, jobData.status);
      if (jobData.status === 'done' || jobData.status === 'failed') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    console.log('Final Job Data Usage:', jobData.usage);
    console.log('Findings Count:', jobData.findings.length);
    console.log('Findings:', JSON.stringify(jobData.findings, null, 2));

    if (jobData.status !== 'done') {
      throw new Error('Job did not complete successfully');
    }
    if (jobData.findings.length !== 10) {
      throw new Error(`Expected exactly 10 findings, got ${jobData.findings.length}`);
    }

    // Check sorted order
    const findings = jobData.findings;
    for (let i = 1; i < findings.length; i++) {
      const prev = findings[i - 1];
      const curr = findings[i];
      if (prev.path !== curr.path) {
        if (prev.path.localeCompare(curr.path) > 0) throw new Error('Ordering incorrect on path');
      } else if (prev.line !== curr.line) {
        if (prev.line > curr.line) throw new Error('Ordering incorrect on line');
      } else if (prev.ruleId.localeCompare(curr.ruleId) > 0) {
        throw new Error('Ordering incorrect on ruleId');
      }
    }
    console.log('✅ Rule ordering correct!');

    // 7. Idempotency Key check
    console.log('\n--- Test 7: Idempotency-Key ---');
    const idemKey = `idem-key-${Date.now()}`;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${BEARER_TOKEN}`,
      'Idempotency-Key': idemKey,
    };

    // First request
    const r1 = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ diff: SAMPLE_DIFF }),
    });
    const d1 = await r1.json();
    console.log('First request jobId:', d1.jobId);

    // Second request: byte-identical body -> same jobId
    const r2 = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ diff: SAMPLE_DIFF }),
    });
    const d2 = await r2.json();
    console.log('Second request jobId:', d2.jobId);
    if (d1.jobId !== d2.jobId) {
      throw new Error('Idempotency failed: different jobIds returned for same key');
    }
    console.log('✅ Idempotency match correct!');

    // Third request: same key + different body -> 409
    const r3 = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ diff: SAMPLE_DIFF + '\n+extra added line' }),
    });
    console.log('Third request status (expected 409):', r3.status);
    const d3 = await r3.json();
    console.log('Error payload:', d3);
    if (r3.status !== 409 || d3.error.code !== 'idempotency_conflict') {
      throw new Error('Idempotency conflict handling failed');
    }
    console.log('✅ Idempotency conflict correct!');

    // 8. Caching check
    console.log('\n--- Test 8: Caching ---');
    const c1 = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BEARER_TOKEN}`,
      },
      // Byte-identical body (SAMPLE_DIFF)
      body: JSON.stringify({ diff: SAMPLE_DIFF }),
    });
    const cd1 = await c1.json();
    console.log('Cached request jobId:', cd1.jobId);
    console.log('Cached request status (expected done):', cd1.status);

    const getCacheRes = await fetch(`${BASE_URL}/v1/reviews/${cd1.jobId}`, {
      headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` },
    });
    const cacheJobData = await getCacheRes.json();
    console.log('Cache Job Usage:', cacheJobData.usage);
    if (cacheJobData.usage.cacheHit !== true) {
      throw new Error('Cache hit validation failed');
    }
    console.log('✅ Cache hit correct!');

    // 9. Chunking check
    console.log('\n--- Test 9: Chunking (>64 KiB) ---');
    // Generate a diff containing 10 files, each having 8 KiB of data to exceed 64 KiB total
    let largeDiff = '';
    for (let f = 0; f < 10; f++) {
      largeDiff += `diff --git a/src/file${f}.ts b/src/file${f}.ts
--- a/src/file${f}.ts
+++ b/src/file${f}.ts
@@ -1,300 @@
`;
      for (let l = 0; l < 250; l++) {
        largeDiff += `+const dummyVar${l} = "this is a long string dummy text to inflate the size of the diff file boundary limit testing 1234567890";\n`;
      }
    }
    console.log('Large diff byte size:', Buffer.byteLength(largeDiff, 'utf-8'));

    const chunkRes = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BEARER_TOKEN}`,
      },
      body: JSON.stringify({ diff: largeDiff }),
    });
    const chunkData = await chunkRes.json();
    console.log('Submitted large diff jobId:', chunkData.jobId);

    // Poll large job
    let largeJobData: any;
    for (let i = 0; i < 20; i++) {
      const getRes = await fetch(`${BASE_URL}/v1/reviews/${chunkData.jobId}`, {
        headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` },
      });
      largeJobData = await getRes.json();
      console.log(`Poll Large Job Status:`, largeJobData.status);
      if (largeJobData.status === 'done' || largeJobData.status === 'failed') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.log('Large Job Chunks Count:', largeJobData.usage.chunks);
    if (largeJobData.usage.chunks <= 1) {
      throw new Error('Expected multiple chunks (>1) for large diff');
    }
    console.log('✅ Chunking boundary logic correct!');

    // 10. SSE Streaming check
    console.log('\n--- Test 10: SSE Streaming & Replay ---');
    const sseJobId = cd1.jobId; // finished job to verify replay
    const sseRes = await fetch(`${BASE_URL}/v1/reviews/${sseJobId}/stream`, {
      headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` },
    });

    if (sseRes.status !== 200) {
      throw new Error('SSE stream connection failed');
    }

    const reader = sseRes.body?.getReader();
    const decoder = new TextDecoder();
    let sseOutput = '';
    if (reader) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseOutput += decoder.decode(value);
      }
    }

    console.log('Replayed SSE raw output size:', sseOutput.length);
    console.log('Contains status events:', sseOutput.includes('event: status'));
    console.log('Contains finding events:', sseOutput.includes('event: finding'));
    console.log('Contains done event:', sseOutput.includes('event: done'));

    if (!sseOutput.includes('event: status') || !sseOutput.includes('event: done')) {
      throw new Error('SSE Stream Replay invalid');
    }
    console.log('✅ SSE Streaming Replay correct!');

    // 10b. Shared review: the diff on request, and saved comments
    console.log('\n--- Test 10b: Comments and diff on a finished review ---');
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${BEARER_TOKEN}` };
    const postComment = (id: string, payload: unknown, headers: Record<string, string> = auth) =>
      fetch(`${BASE_URL}/v1/reviews/${id}/comments`, { method: 'POST', headers, body: JSON.stringify(payload) });

    const noToken = await postComment(jobId, { key: 'src/db.ts:R2', body: 'hi' }, { 'Content-Type': 'application/json' });
    if (noToken.status !== 401) throw new Error(`Comment without a token should be 401, got ${noToken.status}`);

    const missing = await postComment('no-such-job', { key: 'src/db.ts:R2', body: 'hi' });
    if (missing.status !== 404) throw new Error(`Comment on an unknown job should be 404, got ${missing.status}`);

    for (const bad of [{ key: 'src/db.ts', body: 'hi' }, { key: 'src/db.ts:R2', body: '   ' }, { key: 'src/db.ts:R2', body: 'x'.repeat(2001) }, {}]) {
      const r = await postComment(jobId, bad);
      if (r.status !== 422) throw new Error(`Invalid comment ${JSON.stringify(bad).slice(0, 40)} should be 422, got ${r.status}`);
    }

    const created = await postComment(jobId, { key: 'src/db.ts:R2', body: '  Please check this.  ', author: 'Sam' });
    const createdBody = await created.json();
    if (created.status !== 201 || createdBody.body !== 'Please check this.' || createdBody.author !== 'Sam' || !createdBody.id) {
      throw new Error(`Comment was not created correctly: ${created.status} ${JSON.stringify(createdBody)}`);
    }
    const anon = await (await postComment(jobId, { key: 'src/db.ts:L1', body: 'No name given' })).json();
    if (anon.author !== 'Guest') throw new Error('A comment without an author should be signed "Guest"');

    const plain = await (await fetch(`${BASE_URL}/v1/reviews/${jobId}`, { headers: auth })).json();
    if (plain.diff !== undefined) throw new Error('The diff should not be returned unless asked for');
    if (plain.comments.length !== 2) throw new Error(`Expected 2 saved comments, got ${plain.comments.length}`);
    const withDiff = await (await fetch(`${BASE_URL}/v1/reviews/${jobId}?include=diff`, { headers: auth })).json();
    if (withDiff.diff !== SAMPLE_DIFF) throw new Error('include=diff should return the submitted diff');
    console.log('✅ Comments and diff correct!');

    // 10c. Sign in with GitHub
    console.log('\n--- Test 10c: Sign in with GitHub ---');
    const get = (url: string, cookie = '') => fetch(`${BASE_URL}${url}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`)) ?? '';

    const me0 = await (await get('/auth/me')).json();
    if (me0.enabled !== true || me0.user !== null) throw new Error(`/auth/me before sign-in should be enabled with no user: ${JSON.stringify(me0)}`);

    const start = await get(`/auth/github?review=${jobId}`);
    const authorizeUrl = new URL(start.headers.get('location') ?? '');
    const stateCookie = cookieOf(start, 'oauth_state');
    const state = authorizeUrl.searchParams.get('state');
    if (start.status !== 302 || authorizeUrl.pathname !== '/login/oauth/authorize' || authorizeUrl.searchParams.get('client_id') !== 'test-client' || !state || stateCookie !== `oauth_state=${state}`) {
      throw new Error(`GitHub sign-in did not start correctly: ${start.status} ${authorizeUrl}`);
    }
    if (!authorizeUrl.searchParams.get('redirect_uri')?.endsWith('/auth/github/callback')) throw new Error('Wrong redirect_uri');
    const stateCookies = `${stateCookie}; ${cookieOf(start, 'oauth_review')}`;

    const badState = await get(`/auth/github/callback?code=good&state=forged`, stateCookies);
    if (!badState.headers.get('location')?.startsWith('/?auth_error=expired') || cookieOf(badState, 'session')) throw new Error('A wrong state must be refused');
    const badCode = await get(`/auth/github/callback?code=nope&state=${state}`, stateCookies);
    if (!badCode.headers.get('location')?.startsWith('/?auth_error=failed')) throw new Error('A bad code must be refused');
    const stranger = await get(`/auth/github/callback?code=stranger&state=${state}`, stateCookies);
    if (!stranger.headers.get('location')?.startsWith('/?auth_error=not_allowed') || cookieOf(stranger, 'session')) throw new Error('A user not on the list must be refused');

    const ok = await get(`/auth/github/callback?code=good&state=${state}`, stateCookies);
    const session = cookieOf(ok, 'session');
    if (ok.headers.get('location') !== `/#review=${jobId}` || !session) throw new Error(`Allowed sign-in failed: ${ok.headers.get('location')}`);
    if (!ok.headers.getSetCookie().some((c) => c.startsWith('session=') && c.includes('HttpOnly') && c.includes('SameSite=Lax'))) throw new Error('The session cookie must be HttpOnly and SameSite=Lax');

    const me1 = await (await get('/auth/me', session)).json();
    if (me1.user !== 'Octo') throw new Error(`/auth/me after sign-in should name the user: ${JSON.stringify(me1)}`);
    const tampered = session.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    if ((await (await get('/auth/me', tampered)).json()).user !== null) throw new Error('A tampered session must not be accepted');

    // The session works instead of the bearer token, and signs comments with the GitHub username.
    const bySession = (url: string, init: RequestInit = {}) =>
      fetch(`${BASE_URL}${url}`, { ...init, headers: { 'Content-Type': 'application/json', Cookie: session, ...(init.headers as object) } });
    const viaCookie = await bySession(`/v1/reviews/${jobId}`);
    if (viaCookie.status !== 200) throw new Error(`A session should open a review, got ${viaCookie.status}`);
    const cookieComment = await (await bySession(`/v1/reviews/${jobId}/comments`, { method: 'POST', body: JSON.stringify({ key: 'src/db.ts:R2', body: 'From a signed-in user', author: 'Someone Else' }) })).json();
    if (cookieComment.author !== 'Octo' || cookieComment.login !== 'Octo') throw new Error(`A signed-in comment must carry the GitHub username: ${JSON.stringify(cookieComment)}`);
    const foreign = await bySession(`/v1/reviews/${jobId}/comments`, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: JSON.stringify({ key: 'src/db.ts:R2', body: 'cross-site' }) });
    if (foreign.status !== 401) throw new Error(`A cookie request from another site must be refused, got ${foreign.status}`);
    const noAuth = await fetch(`${BASE_URL}/v1/reviews/${jobId}`);
    if (noAuth.status !== 401) throw new Error('No token and no session must still be 401');

    const out = await fetch(`${BASE_URL}/auth/logout`, { method: 'POST', headers: { Cookie: session } });
    if (out.status !== 204 || !out.headers.getSetCookie().some((c) => c.startsWith('session=;') && c.includes('Max-Age=0'))) throw new Error('Logout must clear the session cookie');
    console.log('✅ GitHub sign-in correct!');

    // 10e. The author chooses how long a review is kept, within the server's maximum
    console.log('\n--- Test 10e: Per-review lifetime ---');
    const { reviewLifetime } = await (await fetch(`${BASE_URL}/spec`)).json();
    if (!(reviewLifetime?.defaultHours > 0) || !(reviewLifetime?.maxHours >= reviewLifetime.defaultHours)) throw new Error(`/spec has no usable reviewLifetime: ${JSON.stringify(reviewLifetime)}`);
    const HOUR = 3600000;
    const keptHours = async (ttlHours?: number) => {
      const created = await (await fetch(`${BASE_URL}/v1/reviews`, { method: 'POST', headers: auth, body: JSON.stringify({ diff: SAMPLE_DIFF, options: { provider: 'mock', ...(ttlHours !== undefined && { ttlHours }) } }) })).json();
      let got: any;
      for (let i = 0; i < 40 && got?.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 200));
        got = await (await fetch(`${BASE_URL}/v1/reviews/${created.jobId}`, { headers: auth })).json();
      }
      if (got?.status !== 'done' || typeof got.expiresAt !== 'number') throw new Error(`No expiry on a finished review: ${JSON.stringify(got).slice(0, 200)}`);
      return { hours: Math.round((got.expiresAt - Date.now()) / HOUR), usage: got.usage };
    };
    const wanted = Math.min(3, reviewLifetime.maxHours);
    const chosen = await keptHours(wanted);
    if (chosen.hours < wanted - 1 || chosen.hours > wanted) throw new Error(`Asked for ${wanted} hours, kept ${chosen.hours}`);
    const tooLong = await keptHours(reviewLifetime.maxHours * 10);
    if (tooLong.hours < reviewLifetime.maxHours - 1 || tooLong.hours > reviewLifetime.maxHours) throw new Error(`A request over the maximum was kept ${tooLong.hours} hours, not ${reviewLifetime.maxHours}`);
    const unchosen = await keptHours();
    if (Math.abs(unchosen.hours - reviewLifetime.defaultHours) > 1) throw new Error(`No choice kept ${unchosen.hours} hours, not the default ${reviewLifetime.defaultHours}`);
    if (!unchosen.usage.cacheHit) throw new Error('The lifetime must not split the cache: the same diff should be a cache hit');
    console.log('✅ Each review keeps its own lifetime, capped at the maximum');

    // 10d. Reviews survive a restart when the store lives in Redis (a fake Upstash here)
    console.log('\n--- Test 10d: Reviews and comments survive a restart (Redis store) ---');
    const fakeRedis = await startFakeRedis();
    const REDIS_PORT = 3003;
    const startRedisServer = async () => {
      const child = fork(serverPath, [], {
        env: { ...process.env, PORT: String(REDIS_PORT), AUTH_BEARER_TOKEN: BEARER_TOKEN, UPSTASH_REDIS_REST_URL: fakeRedis.url, UPSTASH_REDIS_REST_TOKEN: FAKE_REDIS_TOKEN },
        silent: true,
      });
      for (let i = 0; i < 40; i++) {
        try {
          if ((await fetch(`http://localhost:${REDIS_PORT}/health`)).ok) return child;
        } catch {}
        await new Promise((r) => setTimeout(r, 250));
      }
      child.kill();
      throw new Error('The server using the Redis store did not start');
    };
    const redisUrl = `http://localhost:${REDIS_PORT}`;
    let first: ChildProcess | undefined;
    let second: ChildProcess | undefined;
    try {
      first = await startRedisServer();
      const created = await (await fetch(`${redisUrl}/v1/reviews`, { method: 'POST', headers: auth, body: JSON.stringify({ diff: SAMPLE_DIFF }) })).json();
      let done: any;
      for (let i = 0; i < 40 && done?.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 250));
        done = await (await fetch(`${redisUrl}/v1/reviews/${created.jobId}`, { headers: auth })).json();
      }
      if (done?.status !== 'done' || !done.findings.length) throw new Error('The review on the Redis-backed server did not finish');
      await fetch(`${redisUrl}/v1/reviews/${created.jobId}/comments`, { method: 'POST', headers: auth, body: JSON.stringify({ key: 'src/db.ts:R2', body: 'Still here after a restart?', author: 'Sam' }) });
      await new Promise((r) => setTimeout(r, 1000)); // the store saves after a short delay
      first.kill();
      first = undefined;
      if (!fakeRedis.hashes.get('diffreview:jobs')?.has(created.jobId)) throw new Error('The review was not written to Redis');

      second = await startRedisServer(); // a fresh process with an empty disk, like a new deploy
      const again = await (await fetch(`${redisUrl}/v1/reviews/${created.jobId}?include=diff`, { headers: auth })).json();
      if (again.status !== 'done' || again.findings.length !== done.findings.length) throw new Error(`The review did not survive the restart: ${JSON.stringify(again).slice(0, 200)}`);
      if (again.diff !== SAMPLE_DIFF || again.comments.length !== 1 || again.comments[0].body !== 'Still here after a restart?') throw new Error('The diff or the comment did not survive the restart');
      console.log('✅ Reviews survive a restart!');
    } finally {
      first?.kill();
      second?.kill();
      fakeRedis.close();
    }

    // 10f. A public service: anyone signs in, the AI model has a daily allowance, and people make their own API keys
    console.log('\n--- Test 10f: Open sign-in, AI allowance and API keys ---');
    const fakeRedis2 = await startFakeRedis();
    const OPEN_PORT = 3004;
    const openUrl = `http://localhost:${OPEN_PORT}`;
    const startOpenServer = async () => {
      const child = fork(serverPath, [], {
        env: {
          ...process.env,
          PORT: String(OPEN_PORT),
          AUTH_BEARER_TOKEN: BEARER_TOKEN,
          GITHUB_CLIENT_ID: 'test-client',
          GITHUB_CLIENT_SECRET: 'test-secret',
          SESSION_SECRET: 'test-session-secret',
          GITHUB_ALLOWED_USERS: '*',
          AI_MODEL_USERS: 'octo',
          AI_MODEL_DAILY_LIMIT: '1',
          AI_MODEL_DAILY_TOTAL: '2',
          LLM_API_KEY: '', // no real model calls: the reviews fail after they are accepted, which is all this test needs
          GITHUB_WEB_BASE: `http://localhost:${FAKE_GITHUB_PORT}`,
          GITHUB_API_BASE: `http://localhost:${FAKE_GITHUB_PORT}`,
          UPSTASH_REDIS_REST_URL: fakeRedis2.url,
          UPSTASH_REDIS_REST_TOKEN: FAKE_REDIS_TOKEN,
        },
        silent: true,
      });
      for (let i = 0; i < 40; i++) {
        try {
          if ((await fetch(`${openUrl}/health`)).ok) return child;
        } catch {}
        await new Promise((r) => setTimeout(r, 250));
      }
      child.kill();
      throw new Error('The open-sign-in server did not start');
    };
    const signInAs = async (code: string) => {
      const start = await fetch(`${openUrl}/auth/github`, { redirect: 'manual' });
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
      const stateCookie = start.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('oauth_state=')) ?? '';
      const done = await fetch(`${openUrl}/auth/github/callback?code=${code}&state=${state}`, { redirect: 'manual', headers: { Cookie: stateCookie } });
      return done.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('session=')) ?? '';
    };
    const as = (cookie: string, url: string, init: RequestInit = {}) =>
      fetch(`${openUrl}${url}`, { ...init, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(init.headers as object) } });
    const withKey = (token: string, url: string, init: RequestInit = {}) =>
      fetch(`${openUrl}${url}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers as object) } });
    const submit = (diff: string, provider: string) => JSON.stringify({ diff, options: { provider } });

    let openServer: ChildProcess | undefined;
    try {
      openServer = await startOpenServer();

      const newbie = await signInAs('newbie');
      const octo = await signInAs('good');
      if (!newbie || !octo) throw new Error('With "*" any GitHub user must be able to sign in');
      const meNew = await (await as(newbie, '/auth/me')).json();
      if (meNew.open !== true || meNew.user !== 'Newbie' || meNew.ai?.unlimited !== false || meNew.ai?.limit !== 1 || meNew.ai?.remaining !== 1) throw new Error(`Unexpected /auth/me for a new person: ${JSON.stringify(meNew)}`);
      if ((await (await as(octo, '/auth/me')).json()).ai?.unlimited !== true) throw new Error('A person in AI_MODEL_USERS must be unlimited');

      // The AI model: one review a day for a new person, none of it counted for Rules, unlimited for a trusted person.
      const first = await as(newbie, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'llm') });
      if (first.status !== 202) throw new Error(`The first AI review should be accepted, got ${first.status}`);
      const second = await as(newbie, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'llm') });
      const secondBody = await second.json();
      if (second.status !== 429 || secondBody.error?.code !== 'ai_quota' || !second.headers.get('retry-after')) throw new Error(`The second AI review should hit the allowance: ${second.status} ${JSON.stringify(secondBody)}`);
      if ((await as(newbie, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'mock') })).status !== 202) throw new Error('The Rules reviewer must stay open when the AI allowance is used up');
      if ((await (await as(newbie, '/auth/me')).json()).ai.remaining !== 0) throw new Error('The allowance should show 0 left');
      for (let i = 0; i < 3; i++) {
        const r = await as(octo, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'llm') });
        if (r.status !== 202) throw new Error(`A trusted person must not be limited, got ${r.status}`);
      }
      const admin = await withKey(BEARER_TOKEN, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'llm') });
      if (admin.status !== 202) throw new Error('The admin token must not be limited');

      // API keys.
      if ((await withKey(BEARER_TOKEN, '/account/keys')).status !== 401) throw new Error('The admin token must not manage keys');
      if ((await fetch(`${openUrl}/account/keys`)).status !== 401) throw new Error('Managing keys needs a session');
      if ((await as(newbie, '/account/keys', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: '{}' })).status !== 401) throw new Error('A key must not be made from another site');
      const made = await (await as(newbie, '/account/keys', { method: 'POST', body: JSON.stringify({ name: 'my-repo' }) })).json();
      if (!/^dr_[\w-]{32}$/.test(made.token ?? '') || made.name !== 'my-repo' || made.prefix !== made.token.slice(0, 8)) throw new Error(`Unexpected new key: ${JSON.stringify(made)}`);
      const listed = await (await as(newbie, '/account/keys')).json();
      if (listed.keys.length !== 1 || JSON.stringify(listed).includes(made.token) || 'token' in listed.keys[0] || 'hash' in listed.keys[0]) throw new Error(`The key list must never reveal the key: ${JSON.stringify(listed)}`);
      if ((await (await as(octo, '/account/keys')).json()).keys.length !== 0) throw new Error('People must only see their own keys');

      const viaKey = await withKey(made.token, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'mock') });
      if (viaKey.status !== 202) throw new Error(`A key should start a review, got ${viaKey.status}`);
      const viaKeyAi = await withKey(made.token, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'llm') });
      if (viaKeyAi.status !== 429) throw new Error(`A key shares its owner's AI allowance, got ${viaKeyAi.status}`);
      if ((await withKey(made.token, '/account/keys')).status !== 401) throw new Error('A key must not make more keys');
      if ((await withKey(`dr_${'z'.repeat(32)}`, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'mock') })).status !== 401) throw new Error('A made-up key must be refused');

      for (let i = 0; i < 4; i++) await as(newbie, '/account/keys', { method: 'POST', body: JSON.stringify({ name: `k${i}` }) });
      if ((await as(newbie, '/account/keys', { method: 'POST', body: '{}' })).status !== 409) throw new Error('A sixth key must be refused');

      // Keys are kept in the store, so they survive a restart, and revoking one stops it at once.
      await new Promise((r) => setTimeout(r, 1000));
      openServer.kill();
      openServer = await startOpenServer();
      const afterRestart = await withKey(made.token, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'mock') });
      if (afterRestart.status !== 202) throw new Error(`A key must still work after a restart, got ${afterRestart.status}`);
      if ((await as(octo, `/account/keys/${made.id}`, { method: 'DELETE' })).status !== 404) throw new Error("Nobody may revoke someone else's key");
      if ((await as(newbie, `/account/keys/${made.id}`, { method: 'DELETE' })).status !== 204) throw new Error('A person must be able to revoke their own key');
      if ((await withKey(made.token, '/v1/reviews', { method: 'POST', body: submit(SAMPLE_DIFF, 'mock') })).status !== 401) throw new Error('A revoked key must stop working');
      console.log('✅ Open sign-in, the AI allowance and API keys work');
    } finally {
      openServer?.kill();
      fakeRedis2.close();
    }

    // 11. LLM Graceful Degradation check
    console.log('\n--- Test 11: LLM Graceful Degradation ---');
    const llmRes = await fetch(`${BASE_URL}/v1/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BEARER_TOKEN}`,
      },
      body: JSON.stringify({
        diff: SAMPLE_DIFF,
        options: { provider: 'llm' }
      }),
    });
    const llmData = await llmRes.json();
    console.log('Submitted LLM review jobId:', llmData.jobId);
    
    // Poll LLM job
    let llmJobData: any;
    for (let i = 0; i < 60; i++) {
      const getRes = await fetch(`${BASE_URL}/v1/reviews/${llmData.jobId}`, {
        headers: { 'Authorization': `Bearer ${BEARER_TOKEN}` },
      });
      llmJobData = await getRes.json();
      console.log(`Poll LLM Job Status:`, llmJobData.status);
      if (llmJobData.status === 'done' || llmJobData.status === 'failed') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.log('LLM Job status:', llmJobData.status);
    if (llmJobData.status === 'failed') {
      console.log('LLM Job error payload:', llmJobData.error);
      if (!llmJobData.error || !llmJobData.error.code || !llmJobData.error.message) {
        throw new Error('LLM graceful degradation failed: invalid error format');
      }
      console.log('✅ LLM Graceful Degradation correct!');
    } else if (llmJobData.status === 'done') {
      console.log('LLM Job findings count:', llmJobData.findings?.length);
      if (!Array.isArray(llmJobData.findings)) {
        throw new Error('LLM job succeeded but did not return findings array');
      }
      console.log('✅ LLM Review Success correct!');
    } else {
      throw new Error(`LLM job did not complete, status is: ${llmJobData.status}`);
    }

    console.log('\n✨ ALL TESTS PASSED SUCCESSFULLY! ✨');
  } finally {
    // Terminate the background server process
    server.kill();
    fakeGithub.close();
    console.log('🛑 Server stopped.');
  }
}

main().catch((err) => {
  console.error('❌ Integration Test Suite Failed:', err);
  process.exit(1);
});
