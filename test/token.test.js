import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tempHome, email, storeAccount } from '../test-support/helpers.js';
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

test('valid credentials stay local and expired credentials refresh through Google', async (t) => {
  tempHome(t);
  storeAccount();
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ access_token: 'fresh-tok', expires_in: 3600 }));
  assert.equal(await getAccessToken(email), 'test-access');
  assert.equal(request.mock.callCount(), 0);

  storeAccount({ expiryDate: 1 });
  assert.equal(await getAccessToken(email), 'fresh-tok');
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url.href, 'https://oauth2.googleapis.com/token');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(Object.fromEntries(options.body), {
    refresh_token: 'test-refresh', client_id: 'client', grant_type: 'refresh_token',
  });
  const record = loadToken(email);
  assert.equal(record.refreshToken, 'test-refresh');
  assert.ok(record.expiryDate > Date.now());
  assert.equal(record.scope, 'https://mail.google.com/ openid email');
  assert.equal(await getAccessToken(email), 'fresh-tok');
  assert.equal(request.mock.callCount(), 1);
});

test('missing, invalid and near-expiry timestamps force a refresh', async (t) => {
  tempHome(t);
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ access_token: 'fresh', expires_in: 3600 }));
  for (const expiryDate of [undefined, 0, 'invalid', Date.now() + 30000]) {
    storeAccount({ expiryDate });
    assert.equal(await getAccessToken(email), 'fresh');
  }
  assert.equal(request.mock.callCount(), 4);
});

test('invalid_grant gives a clear re-login message without secrets', async (t) => {
  tempHome(t);
  storeAccount({ expiryDate: 1 });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'invalid_grant', error_description: 'private' }, { status: 400 }));
  await assert.rejects(getAccessToken(email), (err) => {
    assert.match(err.message, /run login again for this account/);
    assert.doesNotMatch(err.message, /private|test-refresh/);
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
  assert.throws(() => inboxAccount(), /login/i);
  assert.throws(() => loadToken(email), /login/i);
  storeAccount();
  assert.equal(inboxAccount(), email);
  storeAccount({ email: 'bob@example.com' });
  assert.throws(() => inboxAccount(), /Multiple accounts/);
  process.env.GMAIL_IMAP_MINT_ACCOUNT = 'BOB@example.com';
  assert.equal(inboxAccount(), 'bob@example.com');
  assert.equal(inboxAccount(email), email);
  assert.throws(() => inboxAccount(''), /Invalid account/);
});

test('account listing never leaks tokens and rejects corrupt or substituted account files', (t) => {
  tempHome(t);
  const existing = storeAccount({ clientSecret: 'private-client' });
  const another = storeAccount({ email: 'bob@example.com' });
  assert.deepEqual(listTokens().map((row) => row.email), [email, 'bob@example.com']);
  assert.doesNotMatch(JSON.stringify(listTokens()), /private-client|test-access|test-refresh/);
  fs.copyFileSync(another, existing);
  assert.throws(() => loadToken(email), /stored account/i);
  fs.writeFileSync(another, 'bad JSON test-secret');
  assert.throws(() => loadToken('bob@example.com'), (err) => {
    assert.match(err.message, /stored account/i);
    assert.doesNotMatch(err.message, /test-secret/);
    return true;
  });
  assert.deepEqual(listTokens(), []);
});

test('bad refresh results leave the previous file unchanged and expose no raw response', async (t) => {
  tempHome(t);
  const file = storeAccount({ expiryDate: 1 });
  const before = fs.readFileSync(file);
  const request = t.mock.method(globalThis, 'fetch');
  for (const reply of [
    Response.json({ error: 'private-error' }, { status: 500 }),
    Response.json({ error: 'private-error' }, { status: 400 }),
    new Response('<html>private-error</html>'),
    Response.json({}),
    Response.json({ access_token: 'private-error', expires_in: -1 }),
    Response.json({ access_token: 'private-error', expires_in: 0 }),
    Response.json({ access_token: 'private-error', expires_in: 3600, refresh_token: {} }),
    Response.json({ access_token: 'private-error', expires_in: 3600, scope: 'openid' }),
    new Error('private-error'),
  ]) {
    request.mock.mockImplementation(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    await assert.rejects(getAccessToken(email), (err) => {
      assert.doesNotMatch(err.message, /private-error|test-refresh/);
      return true;
    });
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('a rotated refresh token is persisted and missing credentials request a fresh login', async (t) => {
  tempHome(t);
  storeAccount({ expiryDate: 1, refreshToken: null });
  await assert.rejects(getAccessToken(email), /login/i);
  storeAccount({ expiryDate: 1, clientSecret: 'test-secret' });
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ access_token: 'next', refresh_token: 'rotated', expires_in: 3600 }));
  assert.equal(await getAccessToken(email), 'next');
  assert.equal(request.mock.calls[0].arguments[1].body.get('client_secret'), 'test-secret');
  assert.equal(loadToken(email).refreshToken, 'rotated');
});
