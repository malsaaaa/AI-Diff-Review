import crypto from 'node:crypto';
import { Router, Request, Response } from 'express';
import { mayUseService, openSignIn, aiQuota } from './access.js';

// Sign in with GitHub. It is off unless GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and SESSION_SECRET are set.
// Only usernames in GITHUB_ALLOWED_USERS may sign in (or everyone, when it is "*"). The session is a signed cookie, so a restart does not log anyone out,
// and GitHub's own access token is thrown away right after the username is read.

// Read lazily: index.ts loads .env after the imports have run.
const config = () => ({
  id: process.env.GITHUB_CLIENT_ID,
  secret: process.env.GITHUB_CLIENT_SECRET,
  sessionSecret: process.env.SESSION_SECRET,
  web: process.env.GITHUB_WEB_BASE || 'https://github.com',
  api: process.env.GITHUB_API_BASE || 'https://api.github.com',
});

export const authEnabled = (): boolean => {
  const c = config();
  return Boolean(c.id && c.secret && c.sessionSecret);
};

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

const sign = (data: string, secret: string) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const cookiesOf = (req: Request): Record<string, string> =>
  Object.fromEntries(
    (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim().split(/=(.*)/s).slice(0, 2) as [string, string])
      .filter(([name]) => name)
  );

function setCookie(req: Request, res: Response, name: string, value: string, maxAgeSeconds: number) {
  res.append('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${req.secure ? '; Secure' : ''}`);
}

/** The signed-in GitHub username, or undefined when there is no valid session cookie or the person is no longer allowed. */
export function getSessionLogin(req: Request): string | undefined {
  const { sessionSecret } = config();
  const value = cookiesOf(req).session;
  if (!sessionSecret || !value) return undefined;
  const dot = value.lastIndexOf('.');
  if (dot < 1 || !same(value.slice(dot + 1), sign(value.slice(0, dot), sessionSecret))) return undefined;
  try {
    const { login, exp } = JSON.parse(Buffer.from(value.slice(0, dot), 'base64url').toString('utf-8'));
    return typeof login === 'string' && typeof exp === 'number' && exp > Date.now() && mayUseService(login) ? login : undefined;
  } catch {
    return undefined;
  }
}

/** For requests that change data: a cookie session only counts when the request comes from this site. */
export function isSameOrigin(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.get('host');
  } catch {
    return false;
  }
}

export const authRouter = Router();

authRouter.get('/auth/me', (req: Request, res: Response) => {
  const user = authEnabled() ? (getSessionLogin(req) ?? null) : null;
  res.json({ enabled: authEnabled(), open: openSignIn(), user, ...(user && { ai: aiQuota.status(user) }) });
});

authRouter.get('/auth/github', (req: Request, res: Response) => {
  const c = config();
  if (!authEnabled()) {
    res.status(404).json({ error: { code: 'not_found', message: 'Sign in with GitHub is not set up on this server.' } });
    return;
  }
  const state = crypto.randomBytes(16).toString('hex');
  setCookie(req, res, 'oauth_state', state, 600);
  // Remember which shared review to open after signing in (the #fragment never reaches the server).
  const review = typeof req.query.review === 'string' && /^[\w-]{1,64}$/.test(req.query.review) ? req.query.review : '';
  setCookie(req, res, 'oauth_review', review, 600);

  const redirectUri = `${req.protocol}://${req.get('host')}/auth/github/callback`;
  const url = new URL('/login/oauth/authorize', c.web);
  url.search = new URLSearchParams({ client_id: c.id!, redirect_uri: redirectUri, state }).toString();
  res.redirect(url.toString());
});

authRouter.get('/auth/github/callback', async (req: Request, res: Response) => {
  const c = config();
  const cookies = cookiesOf(req);
  const finish = (error?: string) => {
    setCookie(req, res, 'oauth_state', '', 0);
    setCookie(req, res, 'oauth_review', '', 0);
    const review = /^[\w-]{1,64}$/.test(cookies.oauth_review ?? '') ? `#review=${cookies.oauth_review}` : '';
    res.redirect(error ? `/?auth_error=${error}${review}` : `/${review}`);
  };

  const { code, state } = req.query;
  if (!authEnabled()) return finish('failed');
  if (typeof code !== 'string' || typeof state !== 'string' || !cookies.oauth_state || !same(state, cookies.oauth_state)) return finish('expired');

  let login = '';
  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/auth/github/callback`;
    const tokenRes = await fetch(new URL('/login/oauth/access_token', c.web), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'ai-diff-review' },
      body: JSON.stringify({ client_id: c.id, client_secret: c.secret, code, redirect_uri: redirectUri }),
      signal: AbortSignal.timeout(10000),
    });
    const accessToken = ((await tokenRes.json()) as { access_token?: string }).access_token;
    if (!accessToken) return finish('failed');

    const userRes = await fetch(new URL('/user', c.api), {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ai-diff-review' },
      signal: AbortSignal.timeout(10000),
    });
    login = ((await userRes.json()) as { login?: string }).login ?? '';
  } catch {
    return finish('failed');
  }

  if (!login) return finish('failed');
  if (!mayUseService(login)) return finish('not_allowed');

  const payload = Buffer.from(JSON.stringify({ login, exp: Date.now() + SESSION_MS })).toString('base64url');
  setCookie(req, res, 'session', `${payload}.${sign(payload, c.sessionSecret!)}`, SESSION_MS / 1000);
  finish();
});

authRouter.post('/auth/logout', (req: Request, res: Response) => {
  setCookie(req, res, 'session', '', 0);
  res.status(204).end();
});
