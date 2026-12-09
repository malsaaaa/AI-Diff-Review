# Submission: AI Diff Review Service

## Service Information
- **Base URL**: `https://ai-diff-review-c8pe.onrender.com`
- **Access**: the dashboard signs people in with GitHub (at the time of writing the live site lets any GitHub account in). For the API, use the bearer token provided separately by the author, or a personal API key made on the dashboard after signing in. Both work on all `/v1/*` routes.
- **Repository URL**: `https://github.com/malsaaaa/AI-Diff-Review`
- **Dashboard**: the Base URL itself serves a web page where you paste a diff (or a public GitHub pull request link) and watch findings appear as comments under the lines they are about.

## Architecture
The service is built on Node.js and TypeScript, utilizing Express for the HTTP layer. State (jobs, findings, idempotency keys, and caches) is kept in an in-memory data store that persists with debounced background writes: to `data-store.json` by default, or to an Upstash Redis database when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set. Redis keeps reviews, comments and API keys across redeploys on Render's free plan, where the disk is wiped. The live site runs with it. It is reached over plain HTTPS, so there is no driver to install.
Asynchronous job scheduling is managed by a custom FIFO execution queue which limits concurrency to at most 4 active jobs, gracefully queueing further tasks. 

## Provider Design
1. **Mock Provider**: A deterministic, comment-aware rules engine parsing hunk headers to reconstruct target files. It evaluates the exact regex patterns (using lookarounds to prevent false positives on strict comparisons) and runs comment-stripping to reliably detect multi-line empty catch blocks and ignore triggers in comments.
2. **LLM Provider**: Uses raw HTTP fetches against any OpenAI-compatible chat completions API (Groq with `openai/gpt-oss-20b` by default, configurable with `LLM_BASE_URL` and `LLM_MODEL`) in JSON mode. Every finding is validated against the added lines of the diff, so invented locations are dropped. It fails gracefully with clear error statuses if credentials are missing or the API is unreachable.
   - **Chunking and pacing**: LLM diffs are split on file boundaries into small chunks (about 6 KiB, `LLM_CHUNK_BYTES`), because free API tiers limit tokens per minute. Each call retries up to four times on timeouts, network errors, 429 and 5xx responses, honoring `Retry-After`.
   - **Second pass and partial results**: chunks that still fail get one more pass after a pause. If some chunks never succeed, the job still finishes with the findings it has and reports `usage.failedChunks`. Partial results are never cached. If every chunk fails, the job fails.
   - **Fail fast on quota**: a "tokens per day" error, or a `Retry-After` longer than 60 seconds, is not retried, so a spent daily quota fails in seconds with the host's own message.
   - **Free-tier limits**: on Groq's free tier a large diff can take several minutes, and the daily allowance can run out. For anything beyond a demo, use a paid key or another host.

## Verification of Cross-Cutting Behaviors
All of this runs with `npm test` (83 unit tests plus the integration suite) and on every push in GitHub Actions. The integration suite in `src/test/integration.ts` verifies the main requirements:
- **Auth & Spec**: Verified that `/spec` and `/health` are public, and all `/v1/*` routes block missing or wrong tokens with a `401` status.
- **Comments**: Saved comments are validated (line key, 1 to 2000 characters), signed "Guest" when anonymous, returned with the review, and the diff is only returned when `?include=diff` is asked for.
- **Public service**: A second server is started with open sign-in and a fake GitHub. A new person signs in, gets 1 AI-model review and then a 429, while the Rules reviewer stays open and a trusted person and the admin token are never limited. They make an API key that is never shown again after creation, use it to start a review (sharing its owner's AI allowance), and the key cannot make keys. A sixth key is refused, the key survives a restart of the server, nobody else can revoke it, and once revoked it stops working. Unit tests cover the allowlist, the trusted rules and the rolling 24-hour allowance.
- **Live checks**: After the Redis settings were added on Render, a review with a comment was made on the live site and the service was redeployed by hand. The review, its diff, its comment and its 7-day lifetime were all still there afterwards. The GitHub Action was also run on a real pull request against the live service: it posted 4 inline findings on the right lines, failed the check as `fail-on: high` asks, and a re-run on the same commit did not post a second review. That pull request was closed without merging.
- **Surviving a restart**: With a fake Upstash Redis server, a review and its comment are written, the server process is killed and started again with an empty disk, and the review, diff and comment are read back. Unit tests cover the Redis layer: write, replace, delete, size-limited batches, and failures.
- **GitHub sign-in**: A fake GitHub server drives the whole flow: the redirect and `state` cookie, refusal of a forged `state`, a bad code and a user not on the allowed list, an HttpOnly `SameSite=Lax` session cookie, rejection of a tampered cookie and of cookie requests from another origin, comments signed with the GitHub username, and logout.
- **Idempotency**: Checked that duplicate keys with identical bodies yield the same `jobId`, while mismatched bodies yield a `409` conflict.
- **Caching**: Confirmed that byte-identical diffs/options avoid reprocessing, returning a completed state instantly with `"cacheHit": true`.
- **Chunking**: Generated a 300+ KiB diff split across 10 files. Verified that the Rules reviewer parses it into exactly 5 chunks of ≤64 KiB split cleanly on file boundaries.
- **SSE Streaming & Replay**: Validated that connecting to active streams yields sequential events (`status`, `finding`, `done`), and connecting to finished streams replays the identical event sequence before closing.

Further unit tests cover the Rules reviewer and `review-ignore` comments, SARIF output, and the LLM provider against stubbed responses. A fake OpenAI-compatible server tests the LLM chunking end to end: one failed chunk keeps the other findings, a chunk that recovers on the second pass gives a complete result, partial results are not cached, a daily quota fails fast, and a complete result is cached.

## Beyond the Requirements
- **Web dashboard**: a flat diff viewer with a file tree, split and unified views, light and dark themes, a whitespace toggle, and "Viewed" checkboxes. Findings stream in as comments under their lines, with a suggested fix and code.
- **Shared reviews**: you can comment and reply on any line. Comments are saved on the server with the review, and "Copy link" gives a link (`/#review=<id>`) that reopens the review with all comments. The person making a review chooses how long it is kept (1 hour to 30 days, from a "Keep this review for" menu or `options.ttlHours`); the default is 24 hours (`REVIEW_TTL_HOURS`) and the longest allowed is `REVIEW_MAX_TTL_HOURS`. With the Redis store on they survive deploys and restarts; with the file store, Render's free plan clears them on every deploy.
- **Pull request links**: paste `github.com/owner/repo/pull/12` and the browser loads that public PR's diff from GitHub's API. This is limited to public repos and GitHub's 60 requests an hour per network, and the page shows a countdown when that limit is hit.
- **Sign in with GitHub** (optional): an OAuth flow that replaces the token in the dashboard. Only usernames in `GITHUB_ALLOWED_USERS` may sign in (or everyone, with `*`), the session is a signed cookie that survives restarts, and GitHub's own token is discarded after the username is read.
- **Dashboard details**: a "Keep this review for" menu, a "Back to review" button after "Edit diff", and a logo (`public/logo.svg`, with a PNG copy for places that reject SVG). The menu says that anyone signed in who has the link can read the stored diff.
- **Public-service mode**: with open sign-in, anyone can use the Rules reviewer. The AI model has a daily allowance per person and a daily total for everyone, because its host has one shared quota. Signed-in people make personal API keys (hashed, shown once, revocable, limited to 5) for the GitHub Action, and are rate-limited per person instead of per address.
- **SARIF 2.1.0 output**: `GET /v1/reviews/:jobId?format=sarif` for GitHub code scanning.
- **GitHub Action** (`action.yml`): reviews a pull request's diff, adds annotations and one inline review per commit, and can fail the check by severity (`fail-on`).
- **Docker**: a multi-stage `Dockerfile` for deployment.
- **Hardening**: constant-time token comparison, rate limiting per person or key, eviction of old jobs, graceful shutdown that saves state, jobs interrupted by a restart marked as failed, API keys stored only as hashes, and dependencies kept at zero known vulnerabilities (`npm audit` is clean).

## AI Tools & Design Decisions
- **AI Tools Used**: Gemini 3.5 Flash via Antigravity.
- **Rejected AI Suggestion & Why**: The AI initially suggested installing `better-sqlite3` or `sqlite3` for persistence. I rejected this because compile-time binary dependencies frequently fail or have compatibility issues on Windows dev systems. A lightweight, atomic, file-backed JSON store provides the same stability and persistence guarantees with zero native compilation risks and absolute cross-platform reliability. Render's free plan later turned out to wipe the disk on every deploy, so I added an optional Redis store that talks to Upstash over plain HTTPS. That still needs no native driver, and the file store stays as the default.
- **Next Steps (With More Time)**:
  - Add request tracing/correlation IDs for debugging across async loops.
  - Redis now keeps reviews across deploys, but the store still loads everything into memory at startup and rewrites a whole job on each change. For distributed scale, move to a real database (PostgreSQL) with per-job reads and writes.
  - Use a paid LLM key or a self-hosted model. The free tier's per-minute and daily token limits are the main constraint on large diffs.
  - Sign-in could also unlock private repositories for the pull request loader. The daily AI-model counts still live in memory, so a restart gives everyone a fresh allowance. Move them into the store if the service is ever shared widely.
  - Let people edit or delete their comments.
  - Set up horizontal auto-scaling and separate worker threads/microservices for CPU-bound mock scanning and network-bound LLM processing.
