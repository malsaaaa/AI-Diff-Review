// Who may use what. The admin token (AUTH_BEARER_TOKEN) can do anything. Signed-in people and their API keys can use the
// Rules reviewer freely, and the AI model only if they are trusted or still have some of the daily allowance left.

const DAY_MS = 24 * 60 * 60 * 1000;

const list = (value: string | undefined): Set<string> =>
  new Set((value ?? '').split(',').map((u) => u.trim().toLowerCase()).filter(Boolean));

const whole = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

/** Anyone listed in GITHUB_ALLOWED_USERS may sign in; the single entry "*" lets every GitHub user in. */
export const openSignIn = (env: NodeJS.ProcessEnv = process.env): boolean => list(env.GITHUB_ALLOWED_USERS).has('*');

export const mayUseService = (login: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  const allowed = list(env.GITHUB_ALLOWED_USERS);
  return allowed.has('*') || allowed.has(login.toLowerCase());
};

/**
 * People who may use the AI model without a limit: everyone on an explicit allowlist (they were invited by name),
 * plus anyone in AI_MODEL_USERS. When sign-in is open to everyone, only AI_MODEL_USERS.
 */
export const isTrusted = (login: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  const name = login.toLowerCase();
  const allowed = list(env.GITHUB_ALLOWED_USERS);
  return list(env.AI_MODEL_USERS).has(name) || (!allowed.has('*') && allowed.has(name));
};

export interface AiStatus {
  unlimited: boolean;
  /** AI-model reviews this person may still start today. Absent when unlimited. */
  remaining?: number;
  limit?: number;
}

/**
 * Counts AI-model reviews in a rolling 24 hours, per person and for everyone together, because the model host's own
 * quota is shared by all of them. Kept in memory, so a restart starts the count again. shortcut: that resets the
 * allowance on every restart; keep the counts in the store if the service is ever shared widely.
 */
export class AiQuota {
  private perUser = new Map<string, number[]>();
  private all: number[] = [];

  private recent(times: number[] | undefined, now: number): number[] {
    return (times ?? []).filter((t) => now - t < DAY_MS);
  }

  status(login: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): AiStatus {
    if (isTrusted(login, env)) return { unlimited: true };
    const limit = whole(env.AI_MODEL_DAILY_LIMIT, 3);
    const total = whole(env.AI_MODEL_DAILY_TOTAL, 50);
    const mine = this.recent(this.perUser.get(login.toLowerCase()), now).length;
    const everyone = this.recent(this.all, now).length;
    return { unlimited: false, limit, remaining: Math.max(0, Math.min(limit - mine, total - everyone)) };
  }

  /** Records one AI-model review, or says why it is not allowed and when to try again. */
  take(login: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): { ok: true } | { ok: false; retryAfterSeconds: number; reason: 'person' | 'everyone' } {
    if (isTrusted(login, env)) return { ok: true };
    const name = login.toLowerCase();
    const limit = whole(env.AI_MODEL_DAILY_LIMIT, 3);
    const total = whole(env.AI_MODEL_DAILY_TOTAL, 50);
    const mine = this.recent(this.perUser.get(name), now);
    const everyone = this.recent(this.all, now);
    const blocked = (times: number[], max: number, reason: 'person' | 'everyone') =>
      times.length >= max ? { ok: false as const, reason, retryAfterSeconds: Math.max(1, Math.ceil((DAY_MS - (now - (times[times.length - max] ?? now))) / 1000)) } : undefined;
    const no = blocked(mine, limit, 'person') ?? blocked(everyone, total, 'everyone');
    if (no) return no;
    this.perUser.set(name, [...mine, now]);
    this.all = [...everyone, now];
    return { ok: true };
  }
}

export const aiQuota = new AiQuota();
