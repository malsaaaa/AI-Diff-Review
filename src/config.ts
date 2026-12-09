const DEFAULT_TTL_HOURS = 24;

/** How long a finished review is kept, in milliseconds. REVIEW_TTL_HOURS sets it; anything that is not a positive number means 24 hours. */
export function reviewTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const hours = Number(env.REVIEW_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_TTL_HOURS) * 60 * 60 * 1000;
}
