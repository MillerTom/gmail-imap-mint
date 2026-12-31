import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { login } from '../src/oauth.js';
import { listTokens, loadToken } from '../src/token.js';
import { tempHome, email } from '../test-support/helpers.js';

const token = {
  access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600,
  scope: 'https://mail.google.com/ openid email',
};
const profile = { email: 'Alice@Example.com', email_verified: true };
const options = {
  clientId: 'cid', clientSecret: 'test-secret', expectedEmail: email, openBrowser: false, timeoutMs: 5000,
};

// Only the browser-to-loopback request uses a real socket. Google's SDK makes
// the requests under test using Node's fetch, mocked separately in each test.
const browser = globalThis.fetch;
async function authorize(t, params = {}, grant = token, user = profile) {
  tempHome(t);
  const google = t.mock.method(globalThis, 'fetch', async (url) => {
    const reply = url.href === 'https://oauth2.googleapis.com/token' ? grant : user;
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  let onUrl;
  const url = new Promise((resolve) => { onUrl = resolve; });
  const result = login({ ...options, onUrl });
  const auth = new URL(await Promise.race([url, result]));
  const callback = new URL(auth.searchParams.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  callback.search = new URLSearchParams({ state: auth.searchParams.get('state'), code: 'sample-code', ...params });
  return { auth, callback, result, google };
}

test('Google OAuth uses PKCE, offline consent and a verified identity over the loopback callback', async (t) => {
  const { auth, callback, result, google } = await authorize(t);
  assert.equal(auth.origin + auth.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(auth.searchParams.get('client_id'), options.clientId);
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(auth.searchParams.get('access_type'), 'offline');
  assert.equal(auth.searchParams.get('prompt'), 'consent');
  assert.equal(auth.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(auth.searchParams.get('scope'), token.scope);
  assert.ok(auth.searchParams.get('state'));
  assert.equal((await browser(new URL('/favicon.ico', callback))).status, 404);
  const [res, summary] = await Promise.all([browser(callback), result]);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(summary.email, email);
  assert.equal(summary.scope, token.scope);
  assert.ok(summary.expiryDate > Date.now());
  assert.equal(loadToken(email).refreshToken, token.refresh_token);
  assert.doesNotMatch(JSON.stringify([auth.href, summary, await res.text()]), /test-(secret|refresh|access)|sample-code/);

  assert.equal(google.mock.callCount(), 2);
  const [grant, info] = google.mock.calls.map((call) => call.arguments);
  assert.equal(grant[0].href, 'https://oauth2.googleapis.com/token');
  assert.equal(grant[1].method, 'POST');
  const form = new URLSearchParams(grant[1].body);
  assert.equal(form.get('code'), 'sample-code');
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('redirect_uri'), auth.searchParams.get('redirect_uri'));
  assert.equal(form.get('client_secret'), options.clientSecret);
  const challenge = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
  assert.equal(challenge, auth.searchParams.get('code_challenge'));
  assert.equal(info[0].href, 'https://openidconnect.googleapis.com/v1/userinfo');
  assert.equal(info[1].headers.get('authorization'), 'Bearer test-access');
  assert.equal(grant[1].redirect, 'error');
  assert.equal(info[1].redirect, 'error');
});

for (const [name, params, pattern] of [
  ['wrong state', { state: 'wrong' }, /state mismatch/i],
  ['access denied', { error: 'access_denied' }, /access_denied/],
  ['missing code', { code: '' }, /Missing authorization code/],
]) {
  test(`OAuth rejects ${name} before contacting Google`, async (t) => {
    const { callback, result, google } = await authorize(t, params);
    const [res] = await Promise.all([browser(callback), assert.rejects(result, pattern)]);
    assert.equal(res.status, 400);
    assert.equal(google.mock.callCount(), 0);
    assert.deepEqual(listTokens(), []);
  });
}

for (const [name, grant, user, pattern] of [
  ['malformed token JSON', new Response('<html>private-data</html>'), null, /token response/],
  ['empty token response', null, null, /token response/],
  ['malformed userinfo JSON', token, new Response('<html>private-data</html>'), /verified email/],
  ['token service failure', Response.json({ error: 'private-data' }, { status: 400 }), null, /Token exchange failed/],
  ['refresh token missing', { ...token, refresh_token: '' }, null, /refresh token/],
  ['expired token', { ...token, expires_in: -1 }, null, /token response/],
  ['scope missing', { ...token, scope: undefined }, null, /Gmail IMAP access/],
  ['mail scope missing', { ...token, scope: 'openid email' }, null, /Gmail IMAP access/],
  ['mail scope embedded in another URL', { ...token, scope: 'https://example.com/?scope=https://mail.google.com/' }, null, /Gmail IMAP access/],
  ['mail scope with a suffix', { ...token, scope: 'https://mail.google.com/readonly' }, null, /Gmail IMAP access/],
  ['invalid scope separator', { ...token, scope: 'openid\thttps://mail.google.com/' }, null, /Gmail IMAP access/],
  ['array instead of the OAuth scope string', { ...token, scope: ['https://mail.google.com/'] }, null, /Gmail IMAP access/],
  ['unverified profile', token, { ...profile, email_verified: false }, /not verified/],
  ['wrong account', token, { ...profile, email: 'other@example.com' }, /does not match/],
  ['userinfo failure', token, Response.json({}, { status: 500 }), /verified email/],
  ['token network error', new Error('private-data'), null, /Network error/],
  ['userinfo network error', token, new Error('private-data'), /Network error/],
]) {
  test(`OAuth rejects ${name} without storing credentials`, async (t) => {
    const { callback, result, google } = await authorize(t, {}, grant, user);
    const [res] = await Promise.all([browser(callback), assert.rejects(result, (err) => {
      assert.match(err.message, pattern);
      assert.doesNotMatch(err.message, /private-data|test-refresh/);
      return true;
    })]);
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /private-data|test-refresh|sample-code/);
    assert.equal(google.mock.callCount(), user ? 2 : 1);
    assert.deepEqual(listTokens(), []);
  });
}

test('login rejects missing client ID and invalid email before opening a listener', async () => {
  await assert.rejects(login({}), /clientId/);
  await assert.rejects(login({ ...options, expectedEmail: 'invalid' }), /Invalid account/);
});

test('login handles an unavailable loopback port without storing credentials', async (t) => {
  tempHome(t);
  t.mock.method(http.Server.prototype, 'listen', function () {
    this.emit('error', new Error('listener unavailable'));
  });
  await assert.rejects(login(options), /loopback connections/);
  assert.deepEqual(listTokens(), []);
});

test('a failed authorization prompt closes the callback without leaking the URL', async (t) => {
  tempHome(t);
  await assert.rejects(login({ ...options, onUrl(url) { throw new Error(url); } }), {
    message: 'Cannot start browser authorization. Check the OAuth configuration or try --no-open.',
  });
  assert.deepEqual(listTokens(), []);
});

test('login timeout closes a listener that never receives a callback', async (t) => {
  tempHome(t);
  const close = t.mock.method(http.Server.prototype, 'close');
  await assert.rejects(login({ ...options, onUrl() {}, timeoutMs: 50 }), /timed out/);
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(listTokens(), []);
});
