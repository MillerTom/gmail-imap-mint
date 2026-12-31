import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempHome, storeAccount, email } from '../test-support/helpers.js';

function cli(t) {
  const home = tempHome(t);
  const env = { ...process.env, GMAIL_IMAP_MINT_HOME: home };
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GMAIL_IMAP_MINT_ACCOUNT']) delete env[key];
  return (args, extraEnv = {}, entry = 'src/cli.js') => {
    const r = spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 15000,
    });
    assert.ifError(r.error);
    return r;
  };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function failure(result, code) {
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, '');
  const { error } = JSON.parse(result.stderr);
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  assert.equal(typeof error.retryable, 'boolean');
  return error;
}

test('help is linear, lists the commands and works through an npm-style symlink', (t) => {
  const run = cli(t);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--cursor/);
  assert.doesNotMatch(help.stdout, /\x1b/);
  if (process.platform !== 'win32') {
    const link = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'mint link');
    fs.symlinkSync(path.resolve('src/cli.js'), link);
    assert.equal(run(['-h'], {}, link).stdout, help.stdout);
  }
  assert.equal(run(['--version']).stdout.trim(), JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
});

test('offline demo gives a bounded inbox snapshot, no duplicates and a readable UID with no credentials', (t) => {
  const run = cli(t);
  const result = run(['check', '--demo', '--preview', '--limit=1', '--json'], { GMAIL_IMAP_MINT_ACCOUNT: 'invalid' });
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const inbox = success(result);
  assert.equal(inbox.account, 'demo@example.com');
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.matched, 2);
  assert.ok(inbox.messages[0].preview);
  const delta = success(run(['check', '--demo', '--cursor', inbox.cursor]));
  assert.deepEqual(delta.messages, []);
  assert.equal(delta.cursor, inbox.cursor);
  const uid = String(inbox.messages[0].uid);
  const body = success(run(['read', '--demo', '--uid', uid, '--uid-validity', inbox.uidValidity, '--max-chars', '8']));
  assert.equal(body.text.length, 8);
  assert.equal(body.truncated, true);
  failure(run(['read', '--demo', '--uid', '999', '--json']), 'NOT_FOUND');
  assert.deepEqual(success(run(['accounts'])), []);
  assert.deepEqual(fs.readdirSync(process.env.GMAIL_IMAP_MINT_HOME), []);
});

test('only public account metadata goes to stdout and multi-account commands fail closed', (t) => {
  const run = cli(t);
  storeAccount({ clientSecret: 'private-client' });
  storeAccount({ email: 'bill@example.com' });
  const result = run(['accounts', '--json']);
  assert.deepEqual(success(result).map((row) => row.email), [email, 'bill@example.com']);
  assert.doesNotMatch(result.stdout, /test-access|test-refresh|private-client/);
  failure(run(['check', '--json']), 'ACCOUNT_REQUIRED');
  failure(run(['search', '--query', 'newer_than:2d', '--json'], { GMAIL_IMAP_MINT_ACCOUNT: 'missing@example.com' }), 'LOGIN_REQUIRED');
});

test('plain and machine-readable failures leave stdout empty', (t) => {
  const run = cli(t);
  const plain = run(['check']);
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, '');
  assert.match(plain.stderr, /^Error: .*login/);
  assert.equal(failure(run(['--json', 'check']), 'LOGIN_REQUIRED').retryable, false);
  failure(run(['read', '--json']), 'INVALID_ARGUMENT');
  failure(run(['login', '--email', email, '--json']), 'INVALID_ARGUMENT');
});

test('malformed credentials never put JSON fragments, paths or secrets into diagnostics', (t) => {
  const run = cli(t);
  const file = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'sensitive-path.json');
  fs.writeFileSync(file, '{"client_secret": "private-value", bad text');
  const result = run(['login', '--email', email, '--credentials-file', file, '--json']);
  failure(result, 'CREDENTIALS_ERROR');
  assert.doesNotMatch(result.stderr, /sensitive-path|private-value|client_secret/);
});

test('dry-run composes a summary from a file without displaying its content or requiring a login', (t) => {
  const run = cli(t);
  const file = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'test body');
  fs.writeFileSync(file, 'hello');
  const args = ['send', '--to', 'bob@example.com', '--subject', 'test', '--dry-run'];
  failure(run([...args, '--json'], { GMAIL_IMAP_MINT_ACCOUNT: email }), 'INVALID_ARGUMENT');
  const sender = [...args, '--account', email];
  assert.deepEqual(success(run([...sender, '--body-file', file])), {
    dryRun: true, from: email, to: ['bob@example.com'], subject: 'test', bodyChars: 5,
  });
  failure(run([...sender, '--body-file', 'does-not-exist', '--json']), 'FILE_ERROR');
  failure(run([...sender, '--body-file', file, '--body', 'extra', '--json']), 'INVALID_ARGUMENT');
});

test('typos, duplicates, unknown commands and missing values cannot trigger a different action', (t) => {
  const run = cli(t);
  for (const args of [
    ['send', '--dryrun'], ['send', '--body', '--dry-run'], ['send', '--dry-run=false'],
    ['search', '--from', ''], ['check', '--limit', '1', '--limit', '10'],
    ['check', '--demo', '--account', email], ['accounts', '--demo'],
    ['read', '42'], ['other', 'private-value'], ['constructor'], ['--__proto__'],
  ]) {
    const result = run([...args, '--json']);
    failure(result, 'INVALID_ARGUMENT');
    assert.doesNotMatch(result.stderr, /private-value/);
  }
});
