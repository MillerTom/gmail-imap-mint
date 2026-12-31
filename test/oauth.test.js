import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAuthorizationRequest, createPkce, login } from '../src/oauth.js';
import { loadToken } from '../src/token.js';

test('PKCE S256 and authorization request parameters', () => {
  const { verifier, challenge } = createPkce();
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);
  const url = new URL(createAuthorizationRequest({
    clientId: 'cid', redirectUri: 'http://127.0.0.1:1234/callback',
    scopes: ['https://mail.google.com/', 'openid', 'email'], state: 'st', codeChallenge: challenge,
  }));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(url.searchParams.get('scope'), 'https://mail.google.com/ openid email');
});

test('full loopback login flow with mocked fetch, state check, and error param', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gim-oauth-'));
  process.env.GMAIL_IMAP_MINT_HOME = home;
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); delete process.env.GMAIL_IMAP_MINT_HOME; });

  const seen = {};
  const mockFetch = async (url, opts = {}) => {
    if (String(url).includes('token')) {
      seen.tokenBody = opts.body;
      return { ok: true, json: async () => ({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'https://mail.google.com/ openid email' }) };
    }
    return { ok: true, json: async () => ({ email: 'Alice@Example.com', email_verified: true }) };
  };

  let authUrl;
  const p = login({
    clientId: 'cid', clientSecret: 'shh', expectedEmail: 'alice@example.com',
    openBrowser: false, fetchImpl: mockFetch,
    onUrl: (u) => { authUrl = u; },
  });
  await new Promise((r) => setTimeout(r, 150));
  const u = new URL(authUrl);
  assert.ok(u.searchParams.get('code_challenge'));
  const cb = `${u.searchParams.get('redirect_uri')}?code=fake-code&state=${encodeURIComponent(u.searchParams.get('state'))}`;
  const cbRes = await fetch(cb);
  assert.equal(cbRes.status, 200);
  const result = await p;
  assert.equal(result.email, 'alice@example.com');
  assert.ok(seen.tokenBody.includes('code_verifier='));
  assert.equal(loadToken('alice@example.com').refreshToken, 'rt-1');

  // State mismatch rejects cleanly
  let url2;
  const p2 = login({ clientId: 'cid', openBrowser: false, fetchImpl: mockFetch, onUrl: (u) => { url2 = u; } });
  await new Promise((r) => setTimeout(r, 150));
  const u2 = new URL(url2);
  const check2 = assert.rejects(p2, /state mismatch/i);
  const badRes = await fetch(`${u2.searchParams.get('redirect_uri')}?code=x&state=wrong`);
  assert.equal(badRes.status, 400);
  await check2;

  // error param rejects cleanly
  let url3;
  const p3 = login({ clientId: 'cid', openBrowser: false, fetchImpl: mockFetch, onUrl: (u) => { url3 = u; } });
  await new Promise((r) => setTimeout(r, 150));
  const u3 = new URL(url3);
  const check3 = assert.rejects(p3, /access_denied/);
  const errRes = await fetch(`${u3.searchParams.get('redirect_uri')}?error=access_denied&state=${u3.searchParams.get('state')}`);
  assert.equal(errRes.status, 400);
  await check3;
});
