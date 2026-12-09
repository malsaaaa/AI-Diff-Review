import crypto from 'node:crypto';

const PREFIX = 'dr_';

export const hashKey = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

/** True for anything shaped like one of our keys, so ordinary bearer tokens are never looked up as keys. */
export const looksLikeKey = (token: string): boolean => /^dr_[\w-]{32}$/.test(token);

/** A new random key (shown to its owner once), with what is kept about it. */
export function newKey(): { token: string; hash: string; prefix: string } {
  const token = PREFIX + crypto.randomBytes(24).toString('base64url');
  return { token, hash: hashKey(token), prefix: token.slice(0, 8) };
}
