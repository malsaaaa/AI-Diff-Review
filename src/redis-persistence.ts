import { Job, IdempotencyRecord, ApiKey } from './types.js';

// Keeps the store in an Upstash Redis database (over its REST API, so no extra dependency) instead of a file on disk.
// Free hosts such as Render wipe the disk on every deploy; an outside database survives that.
// Layout: one hash each of jobs, idempotency keys and API keys, each value a JSON string.

const JOBS = 'diffreview:jobs';
const IDEM = 'diffreview:idem';
const KEYS = 'diffreview:keys';
const MAX_BATCH_BYTES = 4 * 1024 * 1024; // Upstash accepts about 10 MB per request
const MAX_VALUE_BYTES = 8 * 1024 * 1024;

export interface Changes {
  putJobs: Job[];
  delJobs: string[];
  putIdem: [string, IdempotencyRecord][];
  delIdem: string[];
  putKeys?: ApiKey[];
  delKeys?: string[];
}

type Command = string[];

/** Upstash answers HGETALL with a flat [field, value, field, value, ...] list; an object is accepted too. */
function parseHash<T>(result: unknown): Record<string, T> {
  const pairs: [string, unknown][] = Array.isArray(result)
    ? Array.from({ length: Math.floor(result.length / 2) }, (_, i) => [String(result[2 * i]), result[2 * i + 1]])
    : Object.entries((result as Record<string, unknown>) ?? {});
  const out: Record<string, T> = {};
  for (const [field, raw] of pairs) {
    try {
      out[field] = typeof raw === 'string' ? JSON.parse(raw) : (raw as T);
    } catch {
      console.error(`Skipping unreadable stored record ${field}`);
    }
  }
  return out;
}

export class RedisPersistence {
  constructor(private readonly url: string, private readonly token: string) {}

  /** Set when UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are both present. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): RedisPersistence | undefined {
    const url = env.UPSTASH_REDIS_REST_URL?.trim();
    const token = env.UPSTASH_REDIS_REST_TOKEN?.trim();
    return url && token ? new RedisPersistence(url.replace(/\/+$/, ''), token) : undefined;
  }

  private async pipeline(commands: Command[]): Promise<unknown[]> {
    const res = await fetch(`${this.url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Redis answered ${res.status}`);
    const answers = (await res.json()) as { result?: unknown; error?: string }[];
    const failed = answers.find((a) => a.error);
    if (failed) throw new Error(`Redis error: ${failed.error}`);
    return answers.map((a) => a.result);
  }

  async load(): Promise<{ jobs: Record<string, Job>; idempotencyKeys: Record<string, IdempotencyRecord>; apiKeys: Record<string, ApiKey> }> {
    const [jobs, idem, keys] = await this.pipeline([['HGETALL', JOBS], ['HGETALL', IDEM], ['HGETALL', KEYS]]);
    return { jobs: parseHash<Job>(jobs), idempotencyKeys: parseHash<IdempotencyRecord>(idem), apiKeys: parseHash<ApiKey>(keys) };
  }

  /** Throws if any batch fails, so the caller can try the whole change again (writes are safe to repeat). */
  async write(changes: Changes): Promise<void> {
    const commands: Command[] = [];

    const puts = (key: string, entries: [string, unknown][]) => {
      let batch: string[] = [];
      let bytes = 0;
      const flush = () => {
        if (batch.length) commands.push(['HSET', key, ...batch]);
        batch = [];
        bytes = 0;
      };
      for (const [field, value] of entries) {
        const json = JSON.stringify(value);
        if (json.length > MAX_VALUE_BYTES) {
          console.error(`Not saving ${field}: ${json.length} bytes is too large for the database`); // shortcut: it stays in memory only
          continue;
        }
        if (bytes + json.length > MAX_BATCH_BYTES) flush();
        batch.push(field, json);
        bytes += json.length;
      }
      flush();
    };
    const dels = (key: string, fields: string[]) => {
      for (let i = 0; i < fields.length; i += 100) commands.push(['HDEL', key, ...fields.slice(i, i + 100)]);
    };

    puts(JOBS, changes.putJobs.map((j) => [j.jobId, j]));
    puts(IDEM, changes.putIdem);
    puts(KEYS, (changes.putKeys ?? []).map((k) => [k.id, k]));
    dels(JOBS, changes.delJobs);
    dels(IDEM, changes.delIdem);
    dels(KEYS, changes.delKeys ?? []);

    // One request per command keeps every request under the size limit; HSET batches are already size-capped.
    for (const command of commands) await this.pipeline([command]);
  }
}
