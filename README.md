# <img src="public/logo.svg" alt="" width="32" height="32" align="absmiddle"> AI Diff Review

A web service that reads a git diff and tells you what looks wrong in it: security holes, risky patterns and sloppy code. You can use it from a web page, from an API, or as a GitHub Action on pull requests.

![Dashboard preview](public/dashboard-live.png)

**Live demo:** https://ai-diff-review-c8pe.onrender.com

It runs on a free Render instance, so the first visit after a quiet spell can take about a minute to wake up. On the dashboard, sign in with GitHub to use it: the live demo lets any GitHub account in. The Rules reviewer is open to everyone, and the AI model gives each person a small daily allowance. The API and the GitHub Action take a personal API key, which you create on the dashboard once you are signed in.

## What it does

- **Two reviewers.** *Rules* is a set of fixed checks: fast, free and predictable. *AI model* sends the diff to a language model for a broader read.
- **Live results.** Findings stream in as they are found. The dashboard is a diff viewer with a file tree, split and unified views, light and dark themes, and each finding as a comment under its line. You can add your own comments and replies. They are saved with the review, and "Copy link" gives a link that reopens it with all comments (the person opening it needs to be signed in, or to hold a token or API key). You choose how long a review is kept, from 1 hour to 30 days.
- **From GitHub.** Paste a public pull request link to load its diff, and sign in with GitHub instead of typing a token (see "Sign in with GitHub" below).
- **For other people.** It can run as a public service: anyone with a GitHub account signs in, the AI model has a daily allowance so one person cannot use up the shared quota, and each person can make personal API keys for the GitHub Action (see "Run it as a public service" below).
- **Jobs run in the background.** You submit a diff, get a job id straight away, then fetch or stream the result.
- **Safe to retry.** The same diff is not reviewed twice, and an `Idempotency-Key` header makes repeated requests return the same job.
- **Other outputs.** SARIF for GitHub code scanning, and a GitHub Action that comments on pull requests.

## Quick start

You need Node.js 20 or newer.

```bash
git clone https://github.com/malsaaaa/AI-Diff-Review.git
cd AI-Diff-Review
npm install
```

Create a `.env` file:

```env
AUTH_BEARER_TOKEN=choose-a-long-random-string
LLM_API_KEY=your-llm-api-key
```

- `AUTH_BEARER_TOKEN` is the password clients must send. The server will not start without it.
- `LLM_API_KEY` is only for the AI model reviewer. Without it, Rules still works. A free key from [Groq](https://console.groq.com) works with the defaults.

```bash
npm run dev
```

Open http://localhost:3000, paste a diff (or click "Try a sample") and press "Review diff". You can also paste a link to a public GitHub pull request, such as `github.com/owner/repo/pull/12`, and press "Load diff". Private repositories do not work, and GitHub allows 60 of these loads an hour per network. To get a diff from your own code, run `git diff`.

### Sign in with GitHub (optional)

With this on, people sign in with GitHub instead of typing the access token, and their comments carry their GitHub name and picture. It is off until you set it up, and the token keeps working for the API and the GitHub Action.

1. On GitHub, open Settings, Developer settings, OAuth Apps, New OAuth App. Set the homepage to your site, and the callback URL to `https://your-site/auth/github/callback` (for local use, `http://localhost:3000/auth/github/callback`).
2. Add these to `.env` or your host's settings:

```env
GITHUB_CLIENT_ID=from-the-oauth-app
GITHUB_CLIENT_SECRET=from-the-oauth-app
SESSION_SECRET=another-long-random-string
GITHUB_ALLOWED_USERS=your-username,a-friend
```

Only the usernames in `GITHUB_ALLOWED_USERS` can sign in, so strangers cannot use up the AI model's quota. To let everyone with a GitHub account in, see "Run it as a public service" below. Sessions last 7 days, are kept in a signed cookie, and survive restarts. The server reads your GitHub username and then discards GitHub's token. Do not reuse `AUTH_BEARER_TOKEN` as the session secret, since changing one would then log out the other.

### Run it as a public service (optional)

By default only the people you name can sign in, and everyone they invite shares one token. To let anyone use your copy, set these on the host:

```env
GITHUB_ALLOWED_USERS=*              # any GitHub user may sign in
AI_MODEL_USERS=your-username        # who may use the AI model without a limit
AI_MODEL_DAILY_LIMIT=3              # AI-model reviews per other person per 24 hours (0 turns it off for them)
AI_MODEL_DAILY_TOTAL=50             # AI-model reviews per 24 hours for all of them together
```

- **Rules reviewer:** open to everyone who signs in. It is instant and costs nothing.
- **AI model:** your model host has one quota for everybody, so people who are not trusted get a small daily allowance, and the whole group shares a daily total. The dashboard shows how many are left. A review that is already cached costs nothing and is not counted. The counts are kept in memory, so a restart starts them again.
- **Trusted people:** with a named `GITHUB_ALLOWED_USERS` list (no `*`), everyone on the list is trusted. With `*`, only people in `AI_MODEL_USERS` are. The admin token (`AUTH_BEARER_TOKEN`) is never limited.
- **API keys:** a signed-in person opens "API keys" on the dashboard and creates a key (up to 5). A key works anywhere the token does, reviews as its owner with their allowance, and can be revoked at once. Only a hash of it is stored, so it is shown once. Keys cannot make more keys. A key stops working if its owner is no longer allowed in.
- **Rate limit:** 30 reviews a minute per signed-in person or key (per address for the admin token), so teams on a shared runner do not use each other's allowance.
- **Privacy:** a diff is someone's code. It is stored on the server for the time its author picks (up to `REVIEW_MAX_TTL_HOURS`), and anyone signed in who has the review's link can read it. The dashboard says so next to the lifetime menu.
- **Keep it running:** a public service needs a host that stays awake and keeps its data. Render's free plan sleeps after 15 idle minutes and loses everything on a restart, which also deletes every API key. Use Redis (next section), or a host with a persistent disk, before inviting people.

### Keep reviews across restarts (optional)

By default reviews are saved in a file, and a host that replaces its disk on every deploy (Render's free plan) loses them. To keep them, use a free [Upstash](https://upstash.com) Redis database:

1. Create a Redis database on Upstash, and copy its REST URL and REST token from the database's page.
2. Add them to `.env` or your host's settings:

```env
UPSTASH_REDIS_REST_URL=https://your-database.upstash.io
UPSTASH_REDIS_REST_TOKEN=the-rest-token
```

With both set, reviews, comments, API keys and idempotency keys are stored in Redis, and `data-store.json` is not used. The live demo runs this way, so its reviews survive deploys and restarts. Each review is still deleted when its own lifetime ends. If Redis cannot be reached at startup, the service still starts (empty) and logs the error, and it retries saving every few seconds. Upstash's free plan has monthly request and storage caps, so check its current limits.

To run it in Docker instead:

```bash
docker build -t ai-diff-review .
docker run -p 3000:3000 -e AUTH_BEARER_TOKEN=choose-a-long-random-string -e LLM_API_KEY=your-key ai-diff-review
```

## The two reviewers

### Rules

Checks only the lines a diff adds, and ignores matches inside comments.

Severity shows how serious a finding usually is: **critical** and **high** can be exploited or hide real bugs, **medium** is worth fixing, **low** is tidiness.

| Rule | Finds | Why it matters | Severity |
| :--- | :--- | :--- | :--- |
| `MOCK-001` | `eval` | Runs text as code, so user input can take over the server. | critical |
| `MOCK-002` | Hardcoded credential | A password or key in the code is visible to anyone who can read the repo. | critical |
| `MOCK-INJ` | Prompt-injection text | Text like "ignore previous instructions" tries to talk an AI reviewer into approving bad code. | critical |
| `MOCK-003` | SQL built by string concatenation | A user can type SQL into the value and read or delete data. Use parameterized queries. | high |
| `MOCK-004` | Empty `catch` block | The error disappears and the program carries on, so the failure is hard to find. | high |
| `MOCK-009` | `innerHTML` or `document.write` | Text from a user can run as a script in other people's browsers. | high |
| `MOCK-011` | `exec` with a non-literal command | A crafted value can run any other command on the machine. | high |
| `MOCK-012` | TLS certificate checks turned off | Someone in the middle can read or change the traffic. | high |
| `MOCK-005` | Loose null comparison (`== null`) | Also matches `undefined`, which surprises people. `=== null` is exact. | medium |
| `MOCK-006` | Deep clone through JSON | Silently drops dates and functions, and is slow. Use `structuredClone`. | medium |
| `MOCK-010` | `Math.random` used for a token or password | It is predictable. Use the `crypto` module for secrets. | medium |
| `MOCK-007` | `console.log` left in | Leftover debug output. | low |
| `MOCK-008` | `TODO` and similar markers | A note that something is unfinished. | low |

These are pattern matches, not full understanding, so they can flag harmless code or miss clever cases. The AI model reviewer below covers more.

To silence a finding, add `review-ignore` to the line, or list rules like `// review-ignore MOCK-007,MOCK-008`. Critical rules cannot be silenced, because whoever writes the diff controls its comments.

### AI model

Works with any OpenAI-compatible API. It defaults to Groq with `openai/gpt-oss-20b`; change it with `LLM_BASE_URL` and `LLM_MODEL`. Every finding is checked against the diff, so invented line numbers are dropped.

Free plans limit how much text you can send per minute and per day, so this reviewer:

- reads the diff in small pieces (6 KiB by default, set with `LLM_CHUNK_BYTES`), one after another;
- waits and retries when the host says to slow down, and gives failed pieces a second try at the end;
- returns what it has if some pieces still fail, with `usage.failedChunks` saying how many were skipped. Partial results are never cached;
- fails straight away when the daily allowance is used up, with the host's own message.

A large diff can take several minutes on a free key, and anyone holding your API token can use up its daily allowance. For heavy use, take a paid key.

## API

Every `/v1/*` route needs `Authorization: Bearer <token>`, where the token is the admin token or a personal API key (or a GitHub sign-in session, from the dashboard). `/`, `/health`, `/spec` and `/auth/*` are public. `/account/*` needs a sign-in session.

| Method | Route | Description |
| :--- | :--- | :--- |
| `POST` | `/v1/reviews` | Submit a diff. Returns `202` and a `jobId`. |
| `GET` | `/v1/reviews/:jobId` | Status, findings, usage and saved comments. Add `?include=diff` to get the diff too, or `?format=sarif` for SARIF 2.1.0. |
| `POST` | `/v1/reviews/:jobId/comments` | Save a comment: `{ "key": "src/db.ts:R4", "body": "...", "author": "Sam" }`. `key` is the file path plus `R<new line>` or `L<old line>`. Returns `201`. |
| `GET` | `/v1/reviews/:jobId/stream` | Live events: `status`, `finding`, `done`. A finished job replays them. |
| `GET` | `/health` | Status, version and uptime. |
| `GET` | `/spec` | Limits, providers and the review lifetimes on offer. |
| `GET` | `/auth/me` | Whether sign-in is on and open, who is signed in, and how many AI-model reviews they have left today. |
| `GET` `POST` `DELETE` | `/account/keys` | List, create and revoke your API keys. The new key is only returned once, by `POST`. Needs a sign-in session: a key cannot make keys. |

```bash
curl -X POST http://localhost:3000/v1/reviews \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $AUTH_BEARER_TOKEN" \
  -d '{
    "diff": "diff --git a/src/db.ts b/src/db.ts\n+++ b/src/db.ts\n@@ -1,2 +1,3 @@\n+const x = 1;\n+eval(x);",
    "options": { "provider": "mock", "maxFindings": 100 }
  }'
```

`options` is optional. `provider` is `mock` (the Rules reviewer, the default) or `llm` (the AI model). `maxFindings` caps how many findings come back. `ttlHours` is how long the finished review (and its comments) is kept; leave it out for the default, and anything above the server maximum is lowered to it.

A finding looks like this:

```json
{
  "id": "MOCK-001:src/db.ts:3",
  "ruleId": "MOCK-001",
  "path": "src/db.ts",
  "line": 3,
  "severity": "critical",
  "category": "security",
  "title": "eval usage",
  "evidence": "eval(x);",
  "suggestion": "Remove eval. Parse data with JSON.parse, or call the function you need directly.",
  "suggestedCode": "const data = JSON.parse(input);"
}
```

`suggestion` says how to fix the problem, and `suggestedCode` shows it in code. Both appear in the dashboard, in SARIF and in the GitHub Action comments.

- **Rules reviewer:** always gives a suggestion. The code is a generic example of the safe pattern, not a patch for your exact line, and is left out for `TODO` markers and prompt injection.
- **AI model reviewer:** the model writes both for the offending line when it can. The text is capped at 300 characters and the code at 6 lines. Treat them as advice to check, not a patch to apply.

A job's `status` goes `queued`, `running`, then `done` or `failed`. `usage` reports `inputBytes`, `chunks` and `cacheHit`.

**Errors:** `400` bad JSON, `401` missing or wrong token, `404` unknown job, `409` same `Idempotency-Key` with a different body (or a sixth API key), `413` body over 1 MiB, `422` not a valid diff or comment, `429` more than 30 submissions a minute or the AI-model daily allowance used up (`ai_quota`, with a `Retry-After` header).

Whoever makes a review chooses how long it is kept: the "Keep this review for" menu on the dashboard, or `options.ttlHours` in the API. The menu offers 1 hour, 1 day, 7 days and 30 days, up to the server maximum. `REVIEW_TTL_HOURS` is what is used when nobody chooses (24 hours if unset), and `REVIEW_MAX_TTL_HOURS` is the longest anyone may choose (720, which is 30 days, if unset). "Copy link" shows the date the review will be deleted. Each review holds up to 200 comments; at most the 500 newest reviews are kept whatever their lifetime, and each stores its whole diff. Hosts that wipe the disk on restart (Render's free plan does) clear them sooner, whatever the setting, unless you keep them in Redis (next section).

**Limits:** 1 MiB per request, 4 jobs running at once, 30 submissions per minute per signed-in person or API key (per IP for the admin token), and 3 AI-model reviews a day per person unless they are trusted (see "Run it as a public service").

## GitHub Action

Review every pull request using a deployed copy of the service. Save its token, or a personal API key from the dashboard if the service is public, as a repository secret named `REVIEW_TOKEN`:

```yaml
name: AI Diff Review
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: malsaaaa/AI-Diff-Review@main
        with:
          service-url: https://your-service.example.com
          token: ${{ secrets.REVIEW_TOKEN }}
          fail-on: high        # none, low, medium, high or critical
          provider: mock       # or llm
```

Findings show up as annotations and as one inline review per commit. The check fails if any finding is at or above `fail-on`. Pull requests from forks get annotations only, because GitHub gives them no write access. The action waits up to 5 minutes, so on a free AI key a big pull request can time out; use `mock` for those.

## How it works

- **Express 5** serves the API and the dashboard (`src/index.ts`).
- **A queue** runs up to 4 jobs at a time, splits large diffs, and sends the live events (`src/queue.ts`).
- **A store** keeps jobs and results in memory and saves them to `data-store.json`, or to Upstash Redis when it is set up (`src/store.ts`, `src/redis-persistence.ts`).
- **Two reviewers:** `src/rules-engine.ts` and `src/llm-provider.ts`.
- **Who may do what:** `src/github-auth.ts` signs people in, `src/access.ts` decides who is trusted and counts the AI-model allowance, and `src/accounts.ts` with `src/api-keys.ts` handle personal API keys.
- **A diff parser** works out file paths and line numbers so each finding points at the right line (`src/diff-parser.ts`).

A JSON file is the default on purpose: it needs nothing installed and is enough for one instance. The catch is that jobs are lost when the container or host is replaced, as happens on every deploy on Render's free tier. Redis fixes that (see "Keep reviews across restarts"). It talks to Upstash over plain HTTPS, so there is no database driver to build.

## Tests

```bash
npm test
```

This builds the project, runs the unit tests (the rules, the AI model reviewer against stubbed responses, chunking against a fake AI server, review lifetimes, the Redis layer, and the sign-in allowlist, AI allowance and API key rules), then runs the integration suite against the compiled server. The integration suite uses a fake GitHub and a fake Upstash, so it checks sign-in, the daily allowance, API keys and a restart without any account or API key. The same command runs in CI on every push.

## License

Copyright (c) 2026 malsaaaa. All rights reserved.

This repository is public for viewing and portfolio purposes. No license is granted to copy, modify, distribute or use the code without the author's written permission.
