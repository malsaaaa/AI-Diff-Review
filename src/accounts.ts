import { Router, Request, Response, NextFunction } from 'express';
import { getSessionLogin, isSameOrigin } from './github-auth.js';
import { store } from './store.js';
import { ApiKey } from './types.js';

// Personal API keys, for the GitHub Action and scripts. Managed from the dashboard, so they need a signed-in session:
// a key cannot make more keys, and neither can the admin token.
export const accountRouter = Router();

accountRouter.use('/account', (req: Request, res: Response, next: NextFunction) => {
  const login = getSessionLogin(req);
  if (!login || !isSameOrigin(req)) {
    res.status(401).json({ error: { code: 'unauthorized', message: 'Sign in with GitHub on the dashboard to manage API keys.' } });
    return;
  }
  res.locals.login = login;
  next();
});

const shown = (k: ApiKey) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.createdAt });

accountRouter.get('/account/keys', (req: Request, res: Response) => {
  res.json({ keys: store.listApiKeys(res.locals.login).map(shown) });
});

accountRouter.post('/account/keys', (req: Request, res: Response) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : '';
  const made = store.createApiKey(res.locals.login, name || 'API key');
  if (!made) {
    res.status(409).json({ error: { code: 'key_limit', message: `You can have at most 5 API keys. Revoke one first.` } });
    return;
  }
  // The only time the key itself is ever shown.
  res.status(201).json({ ...shown(made.key), token: made.token });
});

accountRouter.delete('/account/keys/:id', (req: Request, res: Response) => {
  const id = typeof req.params.id === 'string' ? req.params.id : '';
  if (!store.deleteApiKey(res.locals.login, id)) {
    res.status(404).json({ error: { code: 'not_found', message: 'No such key.' } });
    return;
  }
  res.status(204).end();
});
