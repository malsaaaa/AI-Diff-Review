// Reviews a pull request's diff with an ai-diff-review service, then reports findings as
// workflow annotations and as an inline PR review. Needs Node 18+ (global fetch) and no dependencies.
import fs from 'node:fs';

const RANK = { low: 1, medium: 2, high: 3, critical: 4 };
const env = process.env;
const serviceUrl = env.INPUT_SERVICE_URL.replace(/\/$/, '');
const provider = env.INPUT_PROVIDER || 'mock';
const failOn = env.INPUT_FAIL_ON || 'high';
const api = env.GITHUB_API_URL || 'https://api.github.com';
const repo = env.GITHUB_REPOSITORY;
const ghHeaders = { Authorization: `Bearer ${env.GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' };

const escapeData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProp = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
// A code fence longer than any run of backticks inside, so model-written code cannot close it early.
const fenced = (code) => {
  const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return `${fence}\n${code}\n${fence}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stop = (message) => {
  console.log(`::error::${escapeData(message)}`);
  process.exit(1);
};

const pr = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
if (!pr) stop('ai-diff-review must run on a pull_request event.');
if (failOn !== 'none' && !RANK[failOn]) stop(`fail-on must be none, low, medium, high or critical (got "${failOn}").`);

// 1. Fetch the PR diff from GitHub.
const diffRes = await fetch(`${api}/repos/${repo}/pulls/${pr.number}`, {
  headers: { ...ghHeaders, Accept: 'application/vnd.github.v3.diff' },
});
if (!diffRes.ok) stop(`Could not fetch the PR diff: HTTP ${diffRes.status}`);
const diff = await diffRes.text();
if (!diff.trim()) {
  console.log('Empty diff, nothing to review.');
  process.exit(0);
}

// 2. Submit it. The key makes a re-run on the same commit reuse the earlier job.
const submit = await fetch(`${serviceUrl}/v1/reviews`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${env.INPUT_TOKEN}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': `${repo}#${pr.number}@${pr.head.sha}:${provider}`,
  },
  body: JSON.stringify({ diff, options: { provider } }),
});
if (submit.status === 413 || submit.status === 422) {
  // Not failing the build here would hide unreviewed code, so say it loudly.
  console.log(`::warning::Diff was not reviewed: service answered HTTP ${submit.status} (diffs over 1 MiB are rejected).`);
  process.exit(0);
}
if (!submit.ok) stop(`Review service rejected the request: HTTP ${submit.status}`);
const { jobId } = await submit.json();

// 3. Poll until the job finishes (5 minute limit).
let job;
for (let i = 0; i < 150; i++) {
  const res = await fetch(`${serviceUrl}/v1/reviews/${jobId}`, { headers: { Authorization: `Bearer ${env.INPUT_TOKEN}` } });
  if (!res.ok) stop(`Polling the review job failed: HTTP ${res.status}`);
  job = await res.json();
  if (job.status === 'done' || job.status === 'failed') break;
  await sleep(2000);
}
if (job?.status === 'failed') stop(`Review failed: ${job.error?.message ?? 'unknown error'}`);
if (job?.status !== 'done') stop('Review did not finish within 5 minutes.');

const findings = job.findings;
console.log(`Review finished: ${findings.length} finding(s)${job.usage?.cacheHit ? ' (cached)' : ''}.`);
if (job.usage?.failedChunks) {
  console.log(`::warning::${job.usage.failedChunks} of ${job.usage.chunks} chunk(s) could not be reviewed (LLM errors or rate limits); results are incomplete.`);
}

// 4. Annotations work everywhere, including fork PRs where the token is read-only.
for (const f of findings) {
  const kind = RANK[f.severity] >= RANK.high ? 'error' : f.severity === 'medium' ? 'warning' : 'notice';
  console.log(`::${kind} file=${escapeProp(f.path)},line=${f.line},title=${escapeProp(`${f.ruleId} ${f.title}`)}::${escapeData(f.suggestion ? `${f.evidence}\nSuggested fix: ${f.suggestion}` : f.evidence)}`);
}

// 5. Post one inline review per commit.
if (findings.length) {
  const marker = `<!-- ai-diff-review:${pr.head.sha}:${provider} -->`;
  const prior = await fetch(`${api}/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`, { headers: ghHeaders });
  const already = prior.ok && (await prior.json()).some((r) => r.body?.includes(marker));
  if (!already) {
    const shown = findings.slice(0, 50);
    const res = await fetch(`${api}/repos/${repo}/pulls/${pr.number}/reviews`, {
      method: 'POST',
      headers: { ...ghHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commit_id: pr.head.sha,
        event: 'COMMENT',
        body: `${marker}\nai-diff-review found ${findings.length} issue(s)${findings.length > shown.length ? `, showing the first ${shown.length}` : ''}.`,
        comments: shown.map((f) => ({
          path: f.path,
          line: f.line,
          side: 'RIGHT',
          body: `**${f.severity.toUpperCase()} · ${f.title}** (\`${f.ruleId}\`)\n\n\`\`\`\n${f.evidence.replace(/^\+/, '')}\n\`\`\`${f.suggestion ? `\n\n**Suggested fix:** ${f.suggestion}` : ''}${f.suggestedCode ? `\n\n${fenced(f.suggestedCode)}` : ''}`,
        })),
      }),
    });
    if (!res.ok) console.log(`::warning::Could not post the PR review (HTTP ${res.status}); findings are shown as annotations only.`);
  }
}

// 6. Gate the build.
const blocking = failOn === 'none' ? [] : findings.filter((f) => RANK[f.severity] >= RANK[failOn]);
if (blocking.length) stop(`${blocking.length} finding(s) at or above "${failOn}" severity.`);
