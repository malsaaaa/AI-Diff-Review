import 'dotenv/config'; // the store evicts old jobs as soon as it loads, so REVIEW_TTL_HOURS must already be read
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { jobTtlMs } from './config.js';
import { RedisPersistence, Changes } from './redis-persistence.js';
import { hashKey, newKey } from './api-keys.js';
import { Job, IdempotencyRecord, Finding, ReviewOptions, JobUsage, SSEEvent, ReviewComment, ApiKey } from './types.js';

export function getRequestHash(diff: string, options: ReviewOptions): string {
  const { ttlHours, ...sameResult } = options; // how long a review is kept does not change what it finds, so it must not split the cache
  const content = JSON.stringify({ diff, options: sameResult });
  return crypto.createHash('sha256').update(content).digest('hex');
}

export class DataStore extends EventEmitter {
  private jobs = new Map<string, Job>();
  private idempotencyKeys = new Map<string, IdempotencyRecord>();
  private apiKeys = new Map<string, ApiKey>(); // id -> key
  private keyIdByHash = new Map<string, string>();
  private filePath: string;
  // With UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN set, jobs live in Redis (they survive a redeploy); otherwise in a file.
  private redis = RedisPersistence.fromEnv();
  /** Resolves once stored jobs are loaded. Wait for it before serving requests. */
  public readonly ready: Promise<void>;

  // What changed since the last save, so Redis only gets the jobs that were touched.
  private dirtyJobs = new Set<string>();
  private deletedJobs = new Set<string>();
  private dirtyIdem = new Set<string>();
  private deletedIdem = new Set<string>();
  private dirtyKeys = new Set<string>();
  private deletedKeys = new Set<string>();
  private pending = () => [this.dirtyJobs, this.deletedJobs, this.dirtyIdem, this.deletedIdem, this.dirtyKeys, this.deletedKeys];

  constructor() {
    super();
    this.filePath = path.join(process.cwd(), 'data-store.json');
    this.ready = (this.redis ? this.loadFromRedis() : Promise.resolve(this.loadFromFile())).then(() => this.evict());
    setInterval(() => this.evict(), 60 * 60 * 1000).unref();
  }

  private loadFromFile() {
    try {
      if (fs.existsSync(this.filePath)) this.adopt(JSON.parse(fs.readFileSync(this.filePath, 'utf-8')));
    } catch (e) {
      console.error('Failed to load store from disk:', e);
    }
  }

  // If Redis cannot be reached the service still starts, empty: later writes only add or replace single jobs, so nothing stored is overwritten.
  private async loadFromRedis() {
    try {
      this.adopt(await this.redis!.load());
    } catch (e) {
      console.error('Failed to load the store from Redis:', e);
    }
  }

  private adopt(data: { jobs?: Record<string, Job>; idempotencyKeys?: Record<string, IdempotencyRecord>; apiKeys?: Record<string, ApiKey> }) {
    for (const [key, job] of Object.entries(data.jobs ?? {})) {
      // A job that was queued/running when the process died will never finish: fail it so clients stop polling.
      if (job.status === 'queued' || job.status === 'running') {
        const error = { code: 'interrupted', message: 'Service restarted before this job finished. Please resubmit.' };
        job.status = 'failed';
        job.updatedAt = Date.now();
        job.error = error;
        job.events.push(
          { event: 'status', data: JSON.stringify({ status: 'failed' }) },
          { event: 'done', data: JSON.stringify({ total: 0, usage: job.usage, error }) }
        );
        this.dirtyJobs.add(key);
      }
      this.jobs.set(key, job);
      if (job.status === 'done') this.indexJob(job);
    }
    for (const [key, record] of Object.entries(data.idempotencyKeys ?? {})) this.idempotencyKeys.set(key, record);
    for (const key of Object.values(data.apiKeys ?? {})) this.rememberKey(key);
    if (this.dirtyJobs.size) this.save();
  }

  private touch(jobId: string) {
    this.dirtyJobs.add(jobId);
    this.deletedJobs.delete(jobId);
    this.save();
  }

  private saveTimeout: NodeJS.Timeout | null = null;
  private writing = false;
  private dirtyWhileWriting = false;

  private snapshot(): string {
    return JSON.stringify({
      jobs: Object.fromEntries(this.jobs.entries()),
      idempotencyKeys: Object.fromEntries(this.idempotencyKeys.entries()),
      apiKeys: Object.fromEntries(this.apiKeys.entries()),
    });
  }

  private save() {
    if (this.saveTimeout) {
      return;
    }
    this.saveTimeout = setTimeout(async () => {
      this.saveTimeout = null;
      if (this.writing) {
        this.dirtyWhileWriting = true;
        return;
      }
      this.writing = true;
      try {
        await this.persist();
      } catch (e) {
        console.error('Failed to save the store:', e);
      } finally {
        this.writing = false;
        if (this.dirtyWhileWriting) {
          this.dirtyWhileWriting = false;
          this.save();
        }
      }
    }, 250);
  }

  private async persist() {
    if (!this.redis) {
      // Write directly to file to prevent EPERM locks on Windows rename
      await fs.promises.writeFile(this.filePath, this.snapshot(), 'utf-8');
      for (const s of this.pending()) s.clear(); // only Redis needs them
      return;
    }
    const changes: Changes = {
      putJobs: [...this.dirtyJobs].flatMap((id) => this.jobs.get(id) ?? []),
      delJobs: [...this.deletedJobs],
      putIdem: [...this.dirtyIdem].flatMap((key) => {
        const record = this.idempotencyKeys.get(key);
        return record ? [[key, record] as [string, IdempotencyRecord]] : [];
      }),
      delIdem: [...this.deletedIdem],
      putKeys: [...this.dirtyKeys].flatMap((id) => this.apiKeys.get(id) ?? []),
      delKeys: [...this.deletedKeys],
    };
    const taken = this.pending().map((s) => [...s]);
    for (const s of this.pending()) s.clear();
    try {
      await this.redis.write(changes);
    } catch (e) {
      // Keep the changes for the next attempt, and make sure there is one.
      this.pending().forEach((s, i) => taken[i].forEach((x) => s.add(x)));
      setTimeout(() => this.save(), 5000).unref();
      throw e;
    }
  }

  /** Writes everything pending. Called on shutdown. */
  public async flush() {
    if (this.saveTimeout) clearTimeout(this.saveTimeout);
    this.saveTimeout = null;
    try {
      if (this.redis) await this.persist();
      else fs.writeFileSync(this.filePath, this.snapshot(), 'utf-8');
    } catch (e) {
      console.error('Failed to flush the store:', e);
    }
  }

  // Finished jobs older than their own lifetime (chosen per review; REVIEW_TTL_HOURS, 24 by default, when not chosen), or beyond the newest MAX_JOBS, are dropped along with their idempotency keys.
  private static readonly MAX_JOBS = 500;

  private evict() {
    const now = Date.now();
    const finished = [...this.jobs.values()]
      .filter((j) => j.status === 'done' || j.status === 'failed')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    let changed = false;
    finished.forEach((job, i) => {
      if (i < DataStore.MAX_JOBS && now - job.updatedAt < jobTtlMs(job.options.ttlHours)) return;
      this.jobs.delete(job.jobId);
      this.dirtyJobs.delete(job.jobId);
      this.deletedJobs.add(job.jobId);
      for (const [hash, id] of this.cacheIndex) if (id === job.jobId) this.cacheIndex.delete(hash);
      changed = true;
    });
    for (const [key, rec] of this.idempotencyKeys) {
      if (!this.jobs.has(rec.jobId)) {
        this.idempotencyKeys.delete(key);
        this.dirtyIdem.delete(key);
        this.deletedIdem.add(key);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  // request hash -> id of a completed job, so cache lookups do not re-hash every stored diff
  private cacheIndex = new Map<string, string>();

  private indexJob(job: Job) {
    if (job.usage.failedChunks) return; // incomplete result: never serve it from the cache
    const hash = getRequestHash(job.diff, job.options);
    if (!this.cacheIndex.has(hash)) this.cacheIndex.set(hash, job.jobId);
  }

  public getJob(jobId: string): Job | undefined {
    return this.jobs.get(jobId);
  }

  public createJob(jobId: string, diff: string, options: ReviewOptions): Job {
    this.evict();
    const job: Job = {
      jobId,
      status: 'queued',
      diff,
      options,
      usage: {
        inputBytes: Buffer.byteLength(diff, 'utf-8'),
        chunks: 1, // Will be computed during parsing
        cacheHit: false,
      },
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(jobId, job);
    this.touch(jobId);
    return job;
  }

  public updateJob(jobId: string, updates: Partial<Omit<Job, 'jobId' | 'createdAt'>>): Job {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Job ${jobId} not found`);
    }

    const updatedJob: Job = {
      ...job,
      ...updates,
      updatedAt: Date.now(),
    };

    this.jobs.set(jobId, updatedJob);
    if (updatedJob.status === 'done') this.indexJob(updatedJob);
    this.touch(jobId);
    return updatedJob;
  }

  public static readonly MAX_COMMENTS = 200;

  /** Returns undefined when the job is unknown or already has MAX_COMMENTS. */
  public addComment(jobId: string, input: Omit<ReviewComment, 'id' | 'createdAt'>): ReviewComment | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    const comments = job.comments ?? (job.comments = []);
    if (comments.length >= DataStore.MAX_COMMENTS) return undefined;
    const comment: ReviewComment = { ...input, id: crypto.randomUUID(), createdAt: Date.now() };
    comments.push(comment);
    this.touch(jobId);
    return comment;
  }

  public addSSEEvent(jobId: string, eventType: 'status' | 'finding' | 'done', data: any): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const event: SSEEvent = {
      event: eventType,
      data: JSON.stringify(data),
    };

    job.events.push(event);
    job.updatedAt = Date.now();
    this.jobs.set(jobId, job);
    this.touch(jobId);

    // Emit live event for active stream subscribers
    this.emit(`event:${jobId}`, event);
  }

  public getIdempotencyRecord(key: string): IdempotencyRecord | undefined {
    return this.idempotencyKeys.get(key);
  }

  public setIdempotencyRecord(key: string, record: IdempotencyRecord): void {
    this.idempotencyKeys.set(key, record);
    this.dirtyIdem.add(key);
    this.deletedIdem.delete(key);
    this.save();
  }

  public static readonly MAX_KEYS_PER_USER = 5;

  private rememberKey(key: ApiKey) {
    this.apiKeys.set(key.id, key);
    this.keyIdByHash.set(key.hash, key.id);
  }

  /** Makes a key for a person. Returns undefined when they already have MAX_KEYS_PER_USER. The token is only ever returned here. */
  public createApiKey(login: string, name: string): { key: ApiKey; token: string } | undefined {
    const owner = login.toLowerCase();
    if (this.listApiKeys(owner).length >= DataStore.MAX_KEYS_PER_USER) return undefined;
    const { token, hash, prefix } = newKey();
    const key: ApiKey = { id: crypto.randomUUID(), login: owner, name, prefix, hash, createdAt: Date.now() };
    this.rememberKey(key);
    this.dirtyKeys.add(key.id);
    this.deletedKeys.delete(key.id);
    this.save();
    return { key, token };
  }

  public listApiKeys(login: string): ApiKey[] {
    const owner = login.toLowerCase();
    return [...this.apiKeys.values()].filter((k) => k.login === owner).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Revokes one of a person's own keys. Returns false when there is no such key of theirs. */
  public deleteApiKey(login: string, id: string): boolean {
    const key = this.apiKeys.get(id);
    if (!key || key.login !== login.toLowerCase()) return false;
    this.apiKeys.delete(id);
    this.keyIdByHash.delete(key.hash);
    this.dirtyKeys.delete(id);
    this.deletedKeys.add(id);
    this.save();
    return true;
  }

  /** The key a token belongs to, if any. */
  public findApiKey(token: string): ApiKey | undefined {
    const id = this.keyIdByHash.get(hashKey(token));
    return id ? this.apiKeys.get(id) : undefined;
  }

  public findCompletedCache(diff: string, options: ReviewOptions): Job | undefined {
    const id = this.cacheIndex.get(getRequestHash(diff, options));
    const job = id ? this.jobs.get(id) : undefined;
    return job?.status === 'done' ? job : undefined;
  }
}

// Export single shared store instance
export const store = new DataStore();
