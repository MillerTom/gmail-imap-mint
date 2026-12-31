import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveToken, loadToken, getAccessToken, tokenFilePath } from '../src/token.js';

function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gim-test-'));
  process.env.GMAIL_IMAP_MINT_HOME = dir;
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); delete process.env.GMAIL_IMAP_MINT_HOME; });
  return dir;
}

test('token files use 0700 dir and 0600 atomic files, overwrite cleanly', (t) => {
  const home = tempHome(t);
  const file = saveToken({ email: 'Alice@Example.com', clientId: 'cid', accessToken: 'tok1', refreshToken: 'ref1', expiryDate: Date.now() + 10000 });
  const dirStat = fs.statSync(path.join(home, 'accounts'));
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  saveToken({ email: 'alice@example.com', clientId: 'cid', accessToken: 'tok2', refreshToken: 'ref1', expiryDate: Date.now() + 10000 });
  assert.equal(loadToken('alice@example.com').accessToken, 'tok2');
  assert.equal(fs.readdirSync(path.join(home, 'accounts')).length, 1);
});

test('path traversal and invalid emails rejected', (t) => {
  tempHome(t);
  assert.throws(() => saveToken({ email: '../../etc/passwd' }), /Invalid account email/);
  assert.throws(() => loadToken('../alice@example.com'), /Invalid account email/);
  assert.throws(() => tokenFilePath('alice@example.com/../x'), /Invalid account email/);
});

test('getAccessToken reuses valid token and refreshes expired one preserving refresh token', async (t) => {
  tempHome(t);
  saveToken({ email: 'alice@example.com', clientId: 'cid', accessToken: 'valid-tok', refreshToken: 'ref-orig', expiryDate: Date.now() + 600000 });
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return { ok: true, json: async () => ({ access_token: 'fresh-tok', expires_in: 3600 }) };
  };
  assert.equal(await getAccessToken('alice@example.com', { fetchImpl: mockFetch }), 'valid-tok');
  assert.equal(calls, 0);

  const rec = loadToken('alice@example.com');
  saveToken({ ...rec, expiryDate: Date.now() - 5000 });
  assert.equal(await getAccessToken('alice@example.com', { fetchImpl: mockFetch }), 'fresh-tok');
  assert.equal(calls, 1);
  assert.equal(loadToken('alice@example.com').refreshToken, 'ref-orig');
});

test('invalid_grant gives clear re-login message without secrets', async (t) => {
  tempHome(t);
  saveToken({ email: 'alice@example.com', clientId: 'cid', accessToken: 'old', refreshToken: 'secret-ref', expiryDate: 1 });
  const mockFetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) });
  await assert.rejects(() => getAccessToken('alice@example.com', { fetchImpl: mockFetch }), (err) => {
    assert.match(err.message, /run login again for this account/);
    assert.doesNotMatch(err.message, /secret-ref/);
    return true;
  });
});
