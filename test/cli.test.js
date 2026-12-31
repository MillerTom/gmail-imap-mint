import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('cli --help exits 0 with plain text help', () => {
  const r = spawnSync(process.execPath, ['src/cli.js', '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage:/);
  assert.match(r.stdout, /--dry-run/);
});

test('send --dry-run outputs JSON and makes no network calls', () => {
  const r = spawnSync(process.execPath, [
    'src/cli.js', 'send', '--account', 'alice@example.com', '--to', 'bob@example.com',
    '--subject', 'test', '--body', 'hello', '--dry-run',
  ], { encoding: 'utf8', env: { ...process.env, GMAIL_IMAP_MINT_HOME: '/nonexistent-gim-dir' } });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.deepEqual(parsed, { dryRun: true, from: 'alice@example.com', to: ['bob@example.com'], subject: 'test', bodyChars: 5 });
});
