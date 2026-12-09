// Test file for trying the AI Diff Review Action. It is meant to contain problems and is never merged.
import https from 'node:https';

const apiKey = 'abcd1234abcd1234abcd';

export function run(code: string) {
  return eval(code);
}

export function findUser(db: { query(sql: string): unknown }, name: string) {
  return db.query("SELECT * FROM users WHERE name = '" + name + "'");
}

export const agent = new https.Agent({ rejectUnauthorized: false });
