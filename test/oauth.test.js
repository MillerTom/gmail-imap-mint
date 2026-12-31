import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createAuthorizationRequest, createPkce, login, DEFAULT_USERINFO_URL } from '../src/oauth.js';
import { listTokens, loadToken, DEFAULT_TOKEN_URL } from '../src/token.js';
import { tempHome, email, response } from '../test-support/helpers.js';

const token = { access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600, scope: 'https://mail.google.com/ openid email' };
const profile = { email: 'Alice@Example.com', email_verified: true };

test('PKCE challenge binds a fresh verifier to the offline consent request', () => {
  const { verifier, challenge } = createPkce();
  assert.notEqual(createPkce().verifier, verifier);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  const url = new URL(createAuthorizationRequest({
    clientId: 'cid', redirectUri: 'http://127.0.0.1:1234/callback',
    scopes: ['https://mail.google.com/', 'openid', 'email'], state: 'st', codeChallenge: challenge,
  }));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(url.searchParams.get('scope'), token.scope);
});

// Deliver the exact callback to the HTTP handler, without requiring a socket,
// polling a timer or allowing requests to leave the process.
function begin(t, options = {}) {
  tempHome(t);
  let handle;
  let url;
  const calls = [];
  const server = Object.assign(new EventEmitter(), {
    address: () => ({ port: 23456 }),
    listen(port, host, ready) {
      assert.equal(port, 0);
      assert.equal(host, '127.0.0.1');
      ready();
    },
    close() { this.closed = true; },
  });
  const result = login({
    clientId: 'cid', clientSecret: 'test-secret', expectedEmail: email, openBrowser: false,
    tokenUrl: DEFAULT_TOKEN_URL, userinfoUrl: DEFAULT_USERINFO_URL,
    createServer: (handler) => { handle = handler; return server; },
    onUrl: (value) => { url = new URL(value); },
    fetchImpl: async (endpoint, init) => {
      calls.push({ endpoint, ...init });
      return response(calls.length === 1 ? token : profile);
    },
    ...options,
  });
  const request = async (params = {}, path = '/callback') => {
    const query = new URLSearchParams({ state: url.searchParams.get('state'), code: 'sample-code', ...params });
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.body = body; },
    };
    await handle({ method: 'GET', url: `${path}?${query}` }, res);
    return res;
  };
  return { result, request, url, calls, server };
}

test('loopback login validates identity and keeps secrets out of the browser and result', async (t) => {
  const { request, result, url, calls, server } = begin(t);
  assert.equal((await request({}, '/favicon.ico')).status, 404);
  assert.equal(calls.length, 0);
  const callback = await request();
  assert.equal(callback.status, 200);
  assert.equal(callback.headers['cache-control'], 'no-store');
  const summary = await result;
  assert.equal(summary.email, email);
  assert.equal(server.closed, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].endpoint, DEFAULT_TOKEN_URL);
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('code'), 'sample-code');
  assert.equal(form.get('redirect_uri'), url.searchParams.get('redirect_uri'));
  assert.equal(crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(calls[1].endpoint, DEFAULT_USERINFO_URL);
  assert.equal(calls[1].headers.authorization, 'Bearer test-access');
  assert.equal(loadToken(email).refreshToken, 'test-refresh');
  assert.doesNotMatch(JSON.stringify([summary, callback.body, url]), /test-(secret|refresh|access)|sample-code/);
});

for (const [name, params, pattern] of [
  ['wrong state', { state: 'wrong' }, /state mismatch/i],
  ['access denied', { error: 'access_denied' }, /access_denied/],
  ['untrusted error value', { error: '<script>private-data</script>' }, /authorization failed/],
  ['absent code', { code: '' }, /Missing authorization code/],
]) {
  test(`login rejects ${name} before a token exchange`, async (t) => {
    const { result, request, calls, server } = begin(t);
    const rejected = assert.rejects(result, pattern);
    const reply = await request(params);
    assert.equal(reply.status, 400);
    assert.doesNotMatch(reply.body, /private-data/);
    await rejected;
    assert.equal(calls.length, 0);
    assert.equal(server.closed, true);
    assert.deepEqual(listTokens(), []);
  });
}

for (const [name, first, second, pattern] of [
  ['token service failure', response({ error: 'private-data' }, 400), null, /Token exchange failed/],
  ['refresh token missing', response({ ...token, refresh_token: '' }), null, /refresh token/],
  ['mail scope missing', response({ ...token, scope: 'openid email' }), null, /Gmail IMAP access/],
  ['unverified profile', response(token), response({ ...profile, email_verified: false }), /not verified/],
  ['wrong account', response(token), response({ ...profile, email: 'other@example.com' }), /does not match/],
  ['userinfo failure', response(token), response({}, 500), /verified email/],
  ['token network error', null, null, /Network error/],
  ['userinfo network error', response(token), null, /Network error/],
]) {
  test(`login stores nothing on ${name}`, async (t) => {
    const { result, request } = begin(t, {
      fetchImpl: async (endpoint) => {
        const res = endpoint === DEFAULT_TOKEN_URL ? first : second;
        if (!res) throw new Error('private-data');
        return res;
      },
    });
    const rejected = assert.rejects(result, pattern);
    const reply = await request();
    assert.equal(reply.status, 500);
    assert.doesNotMatch(reply.body, /private-data|test-refresh/);
    await rejected;
    assert.deepEqual(listTokens(), []);
  });
}

test('duplicated and late callbacks cannot persist a token after timeout', async (t) => {
  let complete;
  let calls = 0;
  const { request, result, server } = begin(t, {
    timeoutMs: 25,
    fetchImpl: async () => {
      if (++calls === 1) return response(token);
      return new Promise((resolve) => { complete = resolve; });
    },
  });
  const rejected = assert.rejects(result, /timed out/);
  const first = request();
  assert.equal((await request()).status, 409);
  await rejected;
  assert.equal(server.closed, true);
  complete(response(profile));
  await first;
  assert.equal(calls, 2);
  assert.deepEqual(listTokens(), []);
});

test('loopback bind failure reports an actionable error', async (t) => {
  const { result, server } = begin(t);
  const rejected = assert.rejects(result, /loopback/);
  server.emit('error', new Error('EPERM'));
  await rejected;
});

// Exercise Node's real HTTP socket in CI as well. All Google requests stay stubbed.
if (process.env.GIM_TEST_LOOPBACK === '1') {
  test('real HTTP loopback callback on a random port', async (t) => {
    tempHome(t);
    let ready;
    const url = new Promise((resolve) => { ready = resolve; });
    const result = login({
      clientId: 'cid', expectedEmail: email, openBrowser: false, timeoutMs: 5000,
      tokenUrl: DEFAULT_TOKEN_URL,
      fetchImpl: async (endpoint) => response(endpoint === DEFAULT_TOKEN_URL ? token : profile),
      onUrl: ready,
    });
    const auth = new URL(await Promise.race([url, result]));
    const callback = new URL(auth.searchParams.get('redirect_uri'));
    assert.equal(callback.hostname, '127.0.0.1');
    callback.searchParams.set('state', auth.searchParams.get('state'));
    callback.searchParams.set('code', 'test-code');
    const res = await fetch(callback);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Login complete/);
    assert.equal((await result).email, email);
  });
}
