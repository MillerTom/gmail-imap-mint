import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveToken } from '../src/token.js';

export const email = 'alice@example.com';

export function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mint test '));
  const before = process.env.GMAIL_IMAP_MINT_HOME;
  process.env.GMAIL_IMAP_MINT_HOME = dir;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.GMAIL_IMAP_MINT_HOME;
    else process.env.GMAIL_IMAP_MINT_HOME = before;
  });
  return dir;
}

export function storeAccount(overrides = {}) {
  return saveToken({
    email,
    clientId: 'client',
    accessToken: 'test-access',
    refreshToken: 'test-refresh',
    expiryDate: Date.now() + 600000,
    scope: 'https://mail.google.com/ openid email',
    ...overrides,
  });
}

export function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}
