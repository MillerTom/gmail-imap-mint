import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tempHome, email, storeAccount, response } from '../test-support/helpers.js';
import path from 'node:path';
import { saveToken, loadToken, getAccessToken, tokenFilePath, inboxAccount, listTokens } from '../src/token.js';

test('token files use 0700 dir and 0600 atomic files, overwrite cleanly', (t) => {
  const home = tempHome(t);
  const file = saveToken({ email: 'Alice@Example.com', clientId: 'cid', accessToken: 'tok1', refreshToken: 'ref1', expiryDate: Date.now() + 10000 });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(home, 'accounts')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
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

test('account inference chooses only an unambiguous account, and never overrides the explicit account', (t) => {
  tempHome(t);
  const prev = process.env.GMAIL_IMAP_MINT_ACCOUNT;
  t.after(() => {
    if (prev === undefined) delete process.env.GMAIL_IMAP_MINT_ACCOUNT;
    else process.env.GMAIL_IMAP_MINT_ACCOUNT = prev;
  });
  delete process.env.GMAIL_IMAP_MINT_ACCOUNT;
  assert.throws(() => inboxAccount(), { code: 'LOGIN_REQUIRED' });
  assert.throws(() => loadToken(email), { code: 'LOGIN_REQUIRED' });
  storeAccount();
  assert.equal(inboxAccount(), email);
  storeAccount({ email: 'bob@example.com' });
  assert.throws(() => inboxAccount(), { code: 'ACCOUNT_REQUIRED' });
  process.env.GMAIL_IMAP_MINT_ACCOUNT = 'BOB@example.com';
  assert.equal(inboxAccount(), 'bob@example.com');
  assert.equal(inboxAccount(email), email);
  assert.throws(() => inboxAccount(''), { code: 'INVALID_ARGUMENT' });
});

test('account listing never leaks tokens and rejects corrupt or substituted account files', (t) => {
  tempHome(t);
  const existing = storeAccount({ clientSecret: 'private-client' });
  const another = storeAccount({ email: 'bob@example.com' });
  assert.deepEqual(listTokens().map((row) => row.email), [email, 'bob@example.com']);
  assert.doesNotMatch(JSON.stringify(listTokens()), /private-client|test-access|test-refresh/);
  fs.copyFileSync(another, existing);
  assert.throws(() => loadToken(email), { code: 'ACCOUNT_ERROR' });
  fs.writeFileSync(another, 'bad JSON test-secret');
  assert.throws(() => loadToken('bob@example.com'), (err) => {
    assert.equal(err.code, 'ACCOUNT_ERROR');
    assert.doesNotMatch(err.message, /test-secret/);
    return true;
  });
  assert.deepEqual(listTokens(), []);
});

test('bad refresh results leave the previous file unchanged and expose no raw response', async (t) => {
  tempHome(t);
  const file = storeAccount({ expiryDate: 1 });
  const before = fs.readFileSync(file);
  for (const [fetchImpl, retryable] of [
    [async () => response({ error: 'private-error' }, 500), true],
    [async () => response({ error: 'private-error' }, 400), false],
    [async () => response({}), false],
    [async () => response({ access_token: 'private-error', expires_in: -1 }), false],
    [async () => { throw new Error('private-error'); }, true],
  ]) {
    await assert.rejects(getAccessToken(email, { fetchImpl }), (err) => {
      assert.equal(err.retryable, retryable);
      assert.doesNotMatch(err.message, /private-error/);
      return true;
    });
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('a rotated refresh token is persisted and missing credentials request a fresh login', async (t) => {
  tempHome(t);
  storeAccount({ expiryDate: 1, refreshToken: null });
  await assert.rejects(getAccessToken(email), { code: 'LOGIN_REQUIRED' });
  storeAccount({ expiryDate: 1, clientSecret: 'test-secret' });
  const access = await getAccessToken(email, {
    fetchImpl: async (_url, options) => {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('refresh_token'), 'test-refresh');
      assert.equal(form.get('client_secret'), 'test-secret');
      assert.equal(options.redirect, 'error');
      return response({ access_token: 'next', refresh_token: 'rotated' });
    },
  });
  assert.equal(access, 'next');
  assert.equal(loadToken(email).refreshToken, 'rotated');
});
