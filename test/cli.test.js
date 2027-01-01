import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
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
  for (const cmd of ['search', 'read', 'send']) {
    assert.match(help.stdout, new RegExp(`^  ${cmd}\\s+\\(deprecated: use himalaya for IMAP/SMTP\\)`, 'm'));
  }
  assert.ok(help.stdout.indexOf('  token ') < help.stdout.indexOf('  search '));
  assert.ok(!help.stdout.includes('\x1b'), 'Help must be free of terminal escape sequences');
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
  fs.writeFileSync(file, JSON.stringify({ installed: { client_secret: 'private-value' } }));
  const missing = run(['login', '--email', email, '--credentials-file', file]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No client_id/);
  assert.doesNotMatch(missing.stderr, /sensitive-path|private-value/);
});

for (const format of ['installed', 'web', 'flat']) {
  test(`login --no-open accepts ${format} credentials and stores nothing on denied consent`, async (t) => {
    const home = tempHome(t);
    const file = path.join(home, 'client.json');
    const client = { client_id: 'test-client', client_secret: 'private-secret' };
    fs.writeFileSync(file, JSON.stringify(format === 'flat' ? client : { [format]: client }));
    const child = spawn(process.execPath, [
      'src/cli.js', 'login', '--email', email, '--credentials-file', file, '--no-open',
    ], { timeout: 15000, env: { ...process.env, GOOGLE_CLIENT_ID: 'fallback-client' } });
    const done = once(child, 'close');
    const output = text(child.stdout);
    const diagnostics = [];
    for await (const line of createInterface({ input: child.stderr })) {
      diagnostics.push(line);
      assert.doesNotMatch(line, /deprecated/i);
      if (!line.startsWith('https://')) continue;
      const auth = new URL(line);
      assert.equal(auth.origin, 'https://accounts.google.com');
      assert.equal(auth.searchParams.get('client_id'), client.client_id);
      const callback = new URL(auth.searchParams.get('redirect_uri'));
      assert.equal(callback.hostname, '127.0.0.1');
      callback.search = new URLSearchParams({ error: 'access_denied', state: auth.searchParams.get('state') });
      const res = await fetch(callback, { redirect: 'error' });
      assert.equal(res.status, 400);
      await res.text();
    }
    assert.equal((await done)[0], 1);
    assert.equal(await output, '');
    assert.match(diagnostics.join('\n'), /access_denied/);
    assert.doesNotMatch(diagnostics.join('\n'), /private-secret/);
    assert.equal(fs.existsSync(path.join(home, 'accounts')), false);
  });
}

test('dry-run reads the body file without leaking its content or requiring a login', (t) => {
  const run = cli(t);
  const file = path.join(process.env.GMAIL_IMAP_MINT_HOME, 'test body');
  fs.writeFileSync(file, 'hello');
  const args = ['send', '--to', 'bob@example.com', '--subject', 'test', '--dry-run'];
  assert.match(run(args, { GMAIL_IMAP_MINT_ACCOUNT: email }).stderr, /required option --account/);
  const result = run([...args, '--account', email, '--body-file', file]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, `${WARNINGS.send}\n`);
  assert.deepEqual(JSON.parse(result.stdout), {
    dryRun: true, from: email, to: ['bob@example.com'], subject: 'test', bodyChars: 5,
  });
});

const WARNINGS = {
  search: 'WARNING: built-in search command is deprecated; use himalaya envelope search for IMAP. Token commands (login/accounts/token) remain supported.',
  read: 'WARNING: built-in read command is deprecated; use himalaya message read for IMAP. Token commands (login/accounts/token) remain supported.',
  send: 'WARNING: built-in send command is deprecated; use himalaya message send or msmtp for SMTP. Token commands (login/accounts/token) remain supported.',
};

test('search, read and send warn once on stderr while preserving stdout and exit codes', (t) => {
  const run = cli(t);
  storeAccount({ email: 'second@example.com' });
  for (const [cmd, args] of [['search', []], ['read', ['--uid', '1']]]) {
    const result = run([cmd, ...args]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const lines = result.stderr.split('\n').filter(Boolean);
    assert.equal(lines[0], WARNINGS[cmd]);
    assert.equal(lines.filter((l) => l.startsWith('WARNING:')).length, 1);
    assert.match(lines[1], /^Error: /);
  }
  const sent = run(['send', '--account', email, '--to', 'bob@example.com', '--subject', 'Hi', '--body', 'yo', '--dry-run']);
  assert.equal(sent.status, 0);
  assert.equal(sent.stderr, `${WARNINGS.send}\n`);
  assert.equal(JSON.parse(sent.stdout).dryRun, true);
});

test('accounts and token emit no deprecation warning and keep stderr clean', (t) => {
  const run = cli(t);
  storeAccount({ accessToken: 'ya29.fake-access-token' });
  const accounts = run(['accounts']);
  assert.equal(accounts.status, 0);
  assert.equal(accounts.stderr, '');
  assert.equal(JSON.parse(accounts.stdout)[0].email, email);
  const token = run(['token', '--account', email]);
  assert.equal(token.status, 0);
  assert.equal(token.stderr, '');
  assert.equal(token.stdout, 'ya29.fake-access-token\n');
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
    const lines = result.stderr.split('\n').filter(Boolean);
    const body = lines[0]?.startsWith('WARNING: built-in ') ? lines.slice(1) : lines;
    assert.equal(body[0]?.startsWith('Error: '), true);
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
