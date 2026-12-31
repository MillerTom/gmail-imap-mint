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
    const result = spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 15000,
    });
    assert.ifError(result.error);
    return result;
  };
}

test('help works through the npm bin symlink and paths with spaces', (t) => {
  const run = cli(t);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--query/);
  assert.doesNotMatch(help.stdout, /\x1b/);
  if (process.platform !== 'win32') {
    const link = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'mint link');
    fs.symlinkSync(path.resolve('src/cli.js'), link);
    assert.equal(run(['-h'], {}, link).stdout, help.stdout);
  }
});

test('accounts prints only public metadata and search refuses an ambiguous account', (t) => {
  const run = cli(t);
  storeAccount({ clientSecret: 'private-client' });
  storeAccount({ email: 'bill@example.com' });
  const result = run(['accounts']);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).map((row) => row.email), [email, 'bill@example.com']);
  assert.doesNotMatch(result.stdout, /test-access|test-refresh|private-client/);
  assert.match(run(['search', '--unseen']).stderr, /Multiple accounts/);
  const missing = run(['search', '--query', 'newer_than:2d'], { GMAIL_IMAP_MINT_ACCOUNT: 'missing@example.com' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Run login/);
  assert.equal(missing.stdout, '');
});

test('malformed credentials do not leak JSON fragments or paths in errors', (t) => {
  const run = cli(t);
  const file = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'sensitive-path.json');
  fs.writeFileSync(file, '{"client_secret": "private-value", bad text');
  const result = run(['login', '--email', email, '--credentials-file', file]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /credentials/);
  assert.doesNotMatch(result.stderr, /sensitive-path|private-value|client_secret/);
});

test('dry-run reads the body file without leaking its content or requiring a login', (t) => {
  const run = cli(t);
  const file = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'test body');
  fs.writeFileSync(file, 'hello');
  const args = ['send', '--to', 'bob@example.com', '--subject', 'test', '--dry-run'];
  assert.match(run(args, { GMAIL_IMAP_MINT_ACCOUNT: email }).stderr, /required option --account/);
  const result = run([...args, '--account', email, '--body-file', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    dryRun: true, from: email, to: ['bob@example.com'], subject: 'test', bodyChars: 5,
  });
});

test('unknown commands, typos, duplicates and missing values fail on stderr', (t) => {
  const run = cli(t);
  for (const args of [
    ['send', '--dryrun'], ['send', '--body', '--dry-run'], ['send', '--dry-run=false'],
    ['search', '--from', ''], ['search', '--limit', '1', '--limit', '10'],
    ['read', '--uid', '1a'], ['read', '--uid', '1', '--max-chars', '-5'],
    ['login', '--email', email], ['other', 'private-value'], ['constructor'],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Error: /);
    assert.doesNotMatch(result.stderr, /private-value/);
  }
});

test('a missing send option value cannot consume --dry-run and attempt delivery', (t) => {
  const run = cli(t);
  const send = ['send', '--account', email, '--to', 'bob@example.com', '--subject', 'Preview'];
  for (const flag of ['--body', '--body-file', '--reply-to']) {
    const result = run([...send, flag, '--dry-run']);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Invalid option or missing value/);
  }
});
