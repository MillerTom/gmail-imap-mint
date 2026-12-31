import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Test a consumer installation in isolation, including npm's actual bin link.
// Keep the exact artifact that passed for the release job.
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mint package '));
try {
  const [pack] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', dir]));
  const files = pack.files.map(({ path }) => path);
  for (const required of ['LICENSE', 'README.md', 'src/cli.js', 'package.json']) assert.ok(files.includes(required), required);
  for (const file of files) {
    assert.match(file, /^(LICENSE|README\.md|package\.json|src\/[\w-]+\.js)$/);
  }
  const tarball = path.join(dir, pack.filename);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n');
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', tarball], dir);
  const executable = path.join(dir, 'node_modules', '.bin', pack.name);
  const run = (...args) => execFileSync(executable, args, {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, GMAIL_IMAP_MINT_HOME: path.join(dir, 'empty') },
    timeout: 15000,
  });
  assert.match(run('--help'), /Usage:/);
  assert.equal(run('--version').trim(), pack.version);
  assert.deepEqual(JSON.parse(run('accounts')), []);
  const inbox = JSON.parse(run('check', '--demo', '--preview', '--limit', '1', '--json'));
  const [item] = inbox.messages;
  const message = JSON.parse(run('read', '--demo', '--uid', String(item.uid), '--json'));
  assert.equal(message.text, item.preview);
  assert.deepEqual(JSON.parse(run('check', '--demo', '--cursor', inbox.cursor)).messages, []);
  const preview = JSON.parse(run('send', '--account', 'alice@example.com', '--to', 'bob@example.com', '--subject', 'Test', '--dry-run'));
  assert.equal(preview.dryRun, true);
  const hash = createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
  fs.mkdirSync('dist', { recursive: true });
  fs.copyFileSync(tarball, path.join('dist', pack.filename));
  fs.writeFileSync('dist/SHA256SUMS', `${hash}  ${pack.filename}\n`);
  console.log(`Verified ${pack.filename} (${files.length} files, ${pack.size} bytes)`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
