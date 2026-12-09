const DEFAULT_TTL_HOURS = 24;
const DEFAULT_MAX_TTL_HOURS = 720; // 30 days
const HOUR_MS = 60 * 60 * 1000;

const positive = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** How long a finished review is kept when its author does not choose, in milliseconds. REVIEW_TTL_HOURS sets it; anything that is not a positive number means 24 hours. */
export function reviewTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return (positive(env.REVIEW_TTL_HOURS) ?? DEFAULT_TTL_HOURS) * HOUR_MS;
}

/** The longest a review may be kept, in hours. REVIEW_MAX_TTL_HOURS sets it (30 days by default); it is never below the default lifetime. */
export function maxTtlHours(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(positive(env.REVIEW_MAX_TTL_HOURS) ?? DEFAULT_MAX_TTL_HOURS, reviewTtlMs(env) / HOUR_MS);
}

/** The lifetime in hours for a review whose author asked for `requested`: the default if they gave nothing usable, never more than the maximum. */
export function chooseTtlHours(requested: unknown, env: NodeJS.ProcessEnv = process.env): number {
  const hours = positive(requested);
  return hours === undefined ? reviewTtlMs(env) / HOUR_MS : Math.min(hours, maxTtlHours(env));
}

/** Milliseconds a stored review is kept. Reviews saved before authors could choose have no value and get the default. */
export function jobTtlMs(ttlHours: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  return ttlHours === undefined ? reviewTtlMs(env) : ttlHours * HOUR_MS;
}
