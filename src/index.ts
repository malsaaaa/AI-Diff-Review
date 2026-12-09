import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

import { store, DataStore } from './store.js';
import { authRouter, getSessionLogin, isSameOrigin } from './github-auth.js';
import { accountRouter } from './accounts.js';
import { aiQuota, mayUseService } from './access.js';
import { looksLikeKey } from './api-keys.js';
import { queue } from './queue.js';
import { isValidUnifiedDiff } from './diff-parser.js';
import { toSarif } from './sarif.js';
import { reviewTtlMs, maxTtlHours, chooseTtlHours, jobTtlMs } from './config.js';
import { ReviewOptions, Job } from './types.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const BEARER_TOKEN = process.env.AUTH_BEARER_TOKEN;
if (!BEARER_TOKEN) {
  throw new Error('AUTH_BEARER_TOKEN is not set. Set it in .env or the host environment before starting.');
}

// Constant-time comparison; hashing first makes both buffers the same length.
const tokenMatches = (candidate: string): boolean =>
  crypto.timingSafeEqual(
    crypto.createHash('sha256').update(candidate).digest(),
    crypto.createHash('sha256').update(BEARER_TOKEN).digest()
  );

// Spec Declaration
const SPEC = {
  specVersion: '1.0',
  providers: ['mock', 'llm'],
  limits: {
    maxPayloadBytes: 1048576,
    chunkBytes: 65536,
    maxConcurrentJobs: 4,
    rateLimitPerMinute: 30,
  },
};

const MAX_FINDINGS_CAP = 500;

// Global rate limiting memory store for POST /v1/reviews
const rateLimitWindowMs = 60 * 1000;
const rateLimitMax = 30;
const rateLimits = new Map<string, number[]>(); // ip -> timestamps

// Middlewares

// Behind a reverse proxy (Render) req.ip would otherwise be the proxy's address for every client.
app.set('trust proxy', 1);

// Drop idle IPs so the rate-limit map cannot grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [ip, ts] of rateLimits) {
    if (ts.every((t) => now - t >= rateLimitWindowMs)) rateLimits.delete(ip);
  }
}, rateLimitWindowMs).unref();

// Enable CORS
app.use(cors());

// Serve static files from public folder
app.use(express.static(path.join(process.cwd(), 'public')));

// Configure 1 MiB limit for incoming JSON payload
app.use(
  express.json({
    limit: SPEC.limits.maxPayloadBytes,
  })
);

// Payload limit / Invalid JSON Error Handling Middleware
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && 'status' in err && err.status === 400) {
    res.status(400).json({
      error: {
        code: 'invalid_json',
        message: 'Invalid JSON payload.',
      },
    });
    return;
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    res.status(413).json({
      error: {
        code: 'payload_too_large',
        message: 'Payload exceeds limit of 1 MiB.',
      },
    });
    return;
  }
  next(err);
});

// Sign in with GitHub (/auth/*). Public routes, off unless configured.
app.use(authRouter);
app.use(accountRouter);

// Authentication Middleware for /v1/*: the bearer token, or a GitHub sign-in session from this site.
const authMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : '';
  if (token && tokenMatches(token)) {
    next();
    return;
  }
  // A personal API key counts as its owner, for as long as the owner is still allowed in.
  const key = looksLikeKey(token) ? store.findApiKey(token) : undefined;
  if (key && mayUseService(key.login)) {
    res.locals.login = key.login;
    next();
    return;
  }
  const login = getSessionLogin(req);
  if (login && isSameOrigin(req)) {
    res.locals.login = login;
    next();
    return;
  }

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: {
        code: 'unauthorized',
        message: 'Missing or malformed Authorization header.',
      },
    });
    return;
  }

  res.status(401).json({
    error: {
      code: 'unauthorized',
      message: 'Invalid bearer token.',
    },
  });
};

// Rate Limiter Middleware for POST /v1/reviews. Signed-in people and API keys are counted per person: a GitHub Actions
// runner shares its address with many other users, so counting by address would punish them for each other.
const rateLimitMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const ip = res.locals.login ? `user:${String(res.locals.login).toLowerCase()}` : req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();

  let timestamps = rateLimits.get(ip) || [];
  // Filter out timestamps older than 60s
  timestamps = timestamps.filter((t) => now - t < rateLimitWindowMs);

  if (timestamps.length >= rateLimitMax) {
    const oldestTimestamp = timestamps[0];
    const msToWait = rateLimitWindowMs - (now - oldestTimestamp);
    const retryAfterSeconds = Math.max(1, Math.ceil(msToWait / 1000));

    res.setHeader('Retry-After', retryAfterSeconds.toString());
    res.status(429).json({
      error: {
        code: 'rate_limited',
        message: 'Rate limit exceeded. Please try again later.',
      },
    });
    return;
  }

  timestamps.push(now);
  rateLimits.set(ip, timestamps);
  next();
};

// Public Routes

app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    version: '1.0.0',
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

app.get('/spec', (req: Request, res: Response) => {
  // Read per request so the dashboard offers exactly the lifetimes this server accepts.
  res.status(200).json({ ...SPEC, reviewLifetime: { defaultHours: reviewTtlMs() / 3600000, maxHours: maxTtlHours() } });
});

// Protected V1 Routes

app.use('/v1', authMiddleware);

app.post('/v1/reviews', rateLimitMiddleware, (req: Request, res: Response) => {
  const { diff, options } = req.body;

  // Validate presence and type of diff
  if (typeof diff !== 'string' || !isValidUnifiedDiff(diff)) {
    res.status(422).json({
      error: {
        code: 'invalid_diff',
        message: 'The diff field is missing, empty, or not parseable as a unified diff.',
      },
    });
    return;
  }

  // Parse review options
  const provider = options?.provider === 'llm' ? 'llm' : 'mock';
  const maxFindings = Number.isInteger(options?.maxFindings) && options.maxFindings > 0
    ? Math.min(options.maxFindings, MAX_FINDINGS_CAP)
    : 100;

  const reviewOptions: ReviewOptions = { provider, maxFindings, ttlHours: chooseTtlHours(options?.ttlHours) };

  // Calculate Request Body Hash for Idempotency and Caching checks
  const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');

  // 1. Check Idempotency-Key
  const idempotencyKey = req.headers['idempotency-key'];
  if (typeof idempotencyKey === 'string' && idempotencyKey.trim() !== '') {
    const record = store.getIdempotencyRecord(idempotencyKey);
    if (record) {
      if (record.bodyHash === bodyHash) {
        // Return existing jobId
        const job = store.getJob(record.jobId);
        if (job) {
          res.status(202).json({
            jobId: job.jobId,
            status: job.status,
          });
          return;
        }
      } else {
        // Body mismatch for the same key -> Conflict
        res.status(409).json({
          error: {
            code: 'idempotency_conflict',
            message: 'Idempotency key conflict: body does not match previous request.',
          },
        });
        return;
      }
    }
  }

  // 2. Check Caching
  const cachedJob = store.findCompletedCache(diff, reviewOptions);
  // The AI model's host has one quota for everybody, so people who are not trusted get a small daily allowance.
  // A cached result costs the host nothing, so it is not counted.
  if (!cachedJob && provider === 'llm' && res.locals.login) {
    const taken = aiQuota.take(res.locals.login);
    if (!taken.ok) {
      const limit = aiQuota.status(res.locals.login).limit;
      res.setHeader('Retry-After', String(taken.retryAfterSeconds));
      res.status(429).json({
        error: {
          code: 'ai_quota',
          message: taken.reason === 'person'
            ? `You have used your ${limit} AI-model reviews for today. Use the Rules reviewer, or try again in about ${Math.ceil(taken.retryAfterSeconds / 3600)} hour(s).`
            : 'The AI model has reached its daily limit for everyone on this service. Use the Rules reviewer, or try again later.',
        },
      });
      return;
    }
  }
  const jobId = uuidv4();

  // Create the job record in store
  const newJob = store.createJob(jobId, diff, reviewOptions);
  store.addSSEEvent(jobId, 'status', { status: 'queued' });

  // Record idempotency key if present
  if (typeof idempotencyKey === 'string' && idempotencyKey.trim() !== '') {
    store.setIdempotencyRecord(idempotencyKey, { jobId, bodyHash });
  }

  if (cachedJob) {
    // Cache hit: complete the job immediately using cached results
    queue.completeFromCache(jobId, cachedJob);
    res.status(202).json({
      jobId,
      status: 'done',
    });
  } else {
    // Cache miss: process asynchronously via the queue
    queue.addJob(jobId);
    res.status(202).json({
      jobId,
      status: 'queued',
    });
  }
});

app.get('/v1/reviews/:jobId', (req: Request, res: Response) => {
  const jobId = typeof req.params.jobId === 'string' ? req.params.jobId : '';
  const job = store.getJob(jobId);

  if (!job) {
    res.status(404).json({
      error: {
        code: 'not_found',
        message: 'Job not found.',
      },
    });
    return;
  }

  if (req.query.format === 'sarif') {
    if (job.status !== 'done') {
      res.status(409).json({
        error: { code: 'job_not_done', message: 'SARIF output is only available for finished jobs.' },
      });
      return;
    }
    res.status(200).type('application/sarif+json').send(JSON.stringify(toSarif(job.findings || [])));
    return;
  }

  const responseBody: any = {
    jobId: job.jobId,
    status: job.status,
    usage: job.usage,
    comments: job.comments ?? [],
  };
  // The diff can be up to 1 MiB, so it is only sent when asked for (the dashboard does, to reopen a review).
  if (req.query.include === 'diff') responseBody.diff = job.diff;

  if (job.status === 'done') {
    responseBody.findings = job.findings || [];
  } else if (job.status === 'failed') {
    responseBody.error = job.error;
  }
  // When the review will be deleted. Only known once it has finished, because the clock starts then.
  if (job.status === 'done' || job.status === 'failed') responseBody.expiresAt = job.updatedAt + jobTtlMs(job.options.ttlHours);

  res.status(200).json(responseBody);
});

app.post('/v1/reviews/:jobId/comments', (req: Request, res: Response) => {
  const jobId = typeof req.params.jobId === 'string' ? req.params.jobId : '';
  if (!store.getJob(jobId)) {
    res.status(404).json({ error: { code: 'not_found', message: 'Job not found.' } });
    return;
  }

  const { key, body, author } = req.body ?? {};
  const text = typeof body === 'string' ? body.trim() : '';
  // A signed-in person's GitHub username wins over any name sent in the body, so it cannot be faked.
  const login: string | undefined = res.locals.login;
  const name = login ?? (typeof author === 'string' ? author.trim().slice(0, 40) : '');
  if (typeof key !== 'string' || key.length > 500 || !/:[LR]\d+$/.test(key) || text === '' || text.length > 2000) {
    res.status(422).json({
      error: {
        code: 'invalid_comment',
        message: 'A comment needs a line key such as "src/db.ts:R4" and a body of 1 to 2000 characters.',
      },
    });
    return;
  }

  const comment = store.addComment(jobId, { key, body: text, author: name || 'Guest', ...(login && { login }) });
  if (!comment) {
    res.status(409).json({
      error: { code: 'comment_limit', message: `A review can hold at most ${DataStore.MAX_COMMENTS} comments.` },
    });
    return;
  }
  res.status(201).json(comment);
});

app.get('/v1/reviews/:jobId/stream', (req: Request, res: Response) => {
  const jobId = typeof req.params.jobId === 'string' ? req.params.jobId : '';
  const job = store.getJob(jobId);

  if (!job) {
    res.status(404).json({
      error: {
        code: 'not_found',
        message: 'Job not found.',
      },
    });
    return;
  }

  // Set SSE Headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  const sendEvent = (event: string, data: string) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${data}\n\n`);
  };

  // Replay existing events
  for (const ev of job.events) {
    sendEvent(ev.event, ev.data);
  }

  // If already finished, close connection immediately after replay
  if (job.status === 'done' || job.status === 'failed') {
    res.end();
    return;
  }

  // If still active, subscribe to new events
  const eventHandler = (ev: { event: string; data: string }) => {
    sendEvent(ev.event, ev.data);
    if (ev.event === 'done') {
      cleanup();
    }
  };

  // SSE comment line keeps idle connections from being dropped by proxies.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);

  const cleanup = () => {
    clearInterval(heartbeat);
    store.off(`event:${jobId}`, eventHandler);
    res.end();
  };

  store.on(`event:${jobId}`, eventHandler);

  // Unsubscribe on client disconnect
  req.on('close', () => {
    clearInterval(heartbeat);
    store.off(`event:${jobId}`, eventHandler);
  });
});

// Start Server, once stored reviews are loaded
let server: ReturnType<typeof app.listen> | undefined;
store.ready.then(() => {
  server = app.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`AI Diff Review Service listening on port ${PORT}`);
    console.log(`Health Check: http://localhost:${PORT}/health`);
    console.log(`Service Spec: http://localhost:${PORT}/spec`);
  });
});

// shortcut: running jobs are not drained; they are marked failed on next start. Upgrade if jobs get long.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    server?.close();
    await store.flush();
    process.exit(0);
  });
}
