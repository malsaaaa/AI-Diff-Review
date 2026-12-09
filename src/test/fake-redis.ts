import http from 'node:http';

export const FAKE_REDIS_TOKEN = 'fake-redis-token';

/** A stand-in for Upstash Redis's REST /pipeline endpoint, with just the hash commands the store uses. */
export async function startFakeRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const requests: string[][][] = [];
  const state = { failNext: 0 };

  const run = (command: string[]): { result?: unknown; error?: string } => {
    const [name, key, ...rest] = command;
    const hash = hashes.get(key) ?? new Map<string, string>();
    switch (name) {
      case 'HSET': {
        for (let i = 0; i < rest.length; i += 2) hash.set(rest[i], rest[i + 1]);
        hashes.set(key, hash);
        return { result: rest.length / 2 };
      }
      case 'HDEL':
        return { result: rest.filter((f) => hash.delete(f)).length };
      case 'HGETALL':
        return { result: [...hash.entries()].flat() }; // Upstash answers with a flat list
      default:
        return { error: `ERR unknown command '${name}'` };
    }
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${FAKE_REDIS_TOKEN}`) {
        res.writeHead(401).end('{"error":"Unauthorized"}');
        return;
      }
      if (state.failNext > 0) {
        state.failNext--;
        res.writeHead(503).end('{"error":"down"}');
        return;
      }
      const commands = JSON.parse(body) as string[][];
      requests.push(commands);
      res.setHeader('Content-Type', 'application/json').end(JSON.stringify(commands.map(run)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hashes, requests, state, close: () => server.close() };
}
