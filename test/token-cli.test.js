import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tempHome, storeAccount, email } from '../test-support/helpers.js';
import { main, sanitizeMessage } from '../src/cli.js';

function captureStdout(t) {
  let out = '';
  t.mock.method(process.stdout, 'write', (chunk) => {
    out += chunk;
    return true;
  });
  return () => out;
}

test('token prints only the access token and a newline on stdout', async (t) => {
  tempHome(t);
  storeAccount({ accessToken: 'ya29.fake-test-token' });
  const output = captureStdout(t);
  await main(['token', '--account', email]);
  assert.equal(output(), 'ya29.fake-test-token\n');
});

test('token refreshes expired credentials through the mocked token endpoint', async (t) => {
  tempHome(t);
  storeAccount({ expiryDate: 1, accessToken: 'ya29.stale-fake' });
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ access_token: 'ya29.refreshed-fake', expires_in: 3600 }));
  const output = captureStdout(t);
  await main(['token', '--account', email]);
  assert.equal(output(), 'ya29.refreshed-fake\n');
  assert.equal(request.mock.callCount(), 1);
});

test('help documents the token command and its account option', (t) => {
  tempHome(t);
  const result = spawnSync(process.execPath, ['src/cli.js', 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /token\s+Print a fresh OAuth access token/);
  assert.match(result.stdout, /token options:\n\s+--account <email>/);
});

test('missing account fails non-zero on stderr without leaking stored secrets', (t) => {
  const home = tempHome(t);
  storeAccount({ clientSecret: 'cs.fake-client-secret' });
  const result = spawnSync(process.execPath, [
    'src/cli.js', 'token', '--account', 'missing@example.com',
  ], {
    encoding: 'utf8',
    env: { ...process.env, GMAIL_IMAP_MINT_HOME: home },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Error: No stored token for missing@example\.com/);
  assert.doesNotMatch(result.stderr, /test-refresh|test-access|cs\.fake-client-secret/);
});

test('refresh error payloads never leak refresh tokens on stderr', (t) => {
  const home = tempHome(t);
  storeAccount({ expiryDate: 1, refreshToken: 'rt.fake-refresh-secret' });
  const preload = path.join(home, 'mock-fetch.mjs');
  fs.writeFileSync(preload, `globalThis.fetch = async () => Response.json({
  error: 'invalid_grant',
  error_description: 'Rejected refresh_token=rt.fake-refresh-secret',
  refresh_token: 'rt.fake-refresh-secret',
}, { status: 400 });\n`);
  const result = spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href, path.resolve('src/cli.js'), 'token', '--account', email,
  ], {
    encoding: 'utf8',
    env: { ...process.env, GMAIL_IMAP_MINT_HOME: home },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Error: OAuth refresh failed/);
  assert.doesNotMatch(result.stderr, /rt\.fake-refresh-secret/);
  assert.doesNotMatch(sanitizeMessage('refresh_token: "rt.fake-refresh-secret"'), /rt\.fake-refresh-secret/);
});
