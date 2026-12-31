import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createAuthorizationRequest, createPkce, exchangeCode, login, DEFAULT_USERINFO_URL, DEFAULT_SCOPES } from '../src/oauth.js';
import { listTokens, loadToken, DEFAULT_TOKEN_URL } from '../src/token.js';
import { tempHome, email, response } from '../test-support/helpers.js';

const token = { access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600, scope: DEFAULT_SCOPES.join(' ') };
const profile = { email: 'Alice@Example.com', email_verified: true };
const options = {
  clientId: 'cid', clientSecret: 'test-secret', expectedEmail: email,
  tokenUrl: DEFAULT_TOKEN_URL, userinfoUrl: DEFAULT_USERINFO_URL, scopes: DEFAULT_SCOPES,
  redirectUri: 'http://127.0.0.1:1234/callback', code: 'test-code', verifier: 'test-verifier',
};

test('PKCE challenge binds a fresh verifier to the offline consent request', () => {
  const { verifier, challenge } = createPkce();
  assert.notEqual(createPkce().verifier, verifier);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  const url = new URL(createAuthorizationRequest({ ...options, state: 'st', codeChallenge: challenge }));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(url.searchParams.get('scope'), token.scope);
});

test('token exchange sends the verifier and validates the Google identity', async (t) => {
  const fetchImpl = t.mock.fn(async (url) => response(url === DEFAULT_TOKEN_URL ? token : profile));
  const record = await exchangeCode({ ...options, fetchImpl });
  assert.equal(record.email, email);
  assert.equal(record.refreshToken, token.refresh_token);
  const [grant, info] = fetchImpl.mock.calls;
  const form = new URLSearchParams(grant.arguments[1].body);
  assert.equal(form.get('code_verifier'), options.verifier);
  assert.equal(form.get('redirect_uri'), options.redirectUri);
  assert.equal(info.arguments[0], DEFAULT_USERINFO_URL);
  assert.equal(info.arguments[1].headers.authorization, 'Bearer test-access');
  assert.equal(grant.arguments[1].redirect, 'error');
  assert.equal(info.arguments[1].redirect, 'error');
});

for (const [name, first, second, pattern] of [
  ['malformed token JSON', new Response('<html>private-data</html>'), null, /Token exchange failed/],
  ['malformed userinfo JSON', response(token), new Response('<html>private-data</html>'), /verified email/],
  ['token service failure', response({ error: 'private-data' }, 400), null, /Token exchange failed/],
  ['refresh token missing', response({ ...token, refresh_token: '' }), null, /refresh token/],
  ['mail scope missing', response({ ...token, scope: 'openid email' }), null, /Gmail IMAP access/],
  ['unverified profile', response(token), response({ ...profile, email_verified: false }), /not verified/],
  ['wrong account', response(token), response({ ...profile, email: 'other@example.com' }), /does not match/],
  ['userinfo failure', response(token), response({}, 500), /verified email/],
  ['token network error', null, null, /Network error/],
  ['userinfo network error', response(token), null, /Network error/],
]) {
  test(`token exchange rejects ${name}`, async () => {
    const fetchImpl = async (endpoint) => {
      const res = endpoint === DEFAULT_TOKEN_URL ? first : second;
      if (!res) throw new Error('private-data');
      return res;
    };
    await assert.rejects(exchangeCode({ ...options, fetchImpl }), (err) => {
      assert.match(err.message, pattern);
      assert.doesNotMatch(err.message, /private-data|test-refresh/);
      return true;
    });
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
  await assert.rejects(login({ ...options, openBrowser: false }), /loopback connections/);
  assert.deepEqual(listTokens(), []);
});

test('login timeout closes a listener that never receives a callback', async (t) => {
  tempHome(t);
  t.mock.method(http.Server.prototype, 'listen', () => {});
  const close = t.mock.method(http.Server.prototype, 'close');
  await assert.rejects(login({ ...options, openBrowser: false, timeoutMs: 10 }), /timed out/);
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(listTokens(), []);
});

// CI also exercises the real HTTP listener. All Google requests stay stubbed.
if (process.env.GIM_TEST_LOOPBACK === '1') {
  for (const [name, params, pattern] of [
    ['verified identity', {}, null],
    ['wrong state', { state: 'wrong' }, /state mismatch/i],
    ['access denied', { error: 'access_denied' }, /access_denied/],
    ['missing code', { code: '' }, /Missing authorization code/],
  ]) {
    test(`OAuth loopback callback with ${name}`, async (t) => {
      tempHome(t);
      let ready;
      const url = new Promise((resolve) => { ready = resolve; });
      const fetchImpl = t.mock.fn(async (endpoint) => response(endpoint === DEFAULT_TOKEN_URL ? token : profile));
      const result = login({ ...options, openBrowser: false, timeoutMs: 5000, onUrl: ready, fetchImpl });
      const auth = new URL(await Promise.race([url, result]));
      const callback = new URL(auth.searchParams.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      callback.search = new URLSearchParams({ state: auth.searchParams.get('state'), code: 'sample-code', ...params });
      const check = pattern && assert.rejects(result, pattern);
      const res = await fetch(callback);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      if (pattern) {
        await check;
        assert.equal(res.status, 400);
        assert.equal(fetchImpl.mock.callCount(), 0);
        assert.deepEqual(listTokens(), []);
        return;
      }
      assert.equal(res.status, 200);
      const summary = await result;
      assert.equal(summary.email, email);
      assert.equal(loadToken(email).refreshToken, token.refresh_token);
      assert.doesNotMatch(JSON.stringify([summary, await res.text()]), /test-(secret|refresh|access)|sample-code/);
      const grant = new URLSearchParams(fetchImpl.mock.calls[0].arguments[1].body);
      const challenge = crypto.createHash('sha256').update(grant.get('code_verifier')).digest('base64url');
      assert.equal(challenge, auth.searchParams.get('code_challenge'));
    });
  }
}
