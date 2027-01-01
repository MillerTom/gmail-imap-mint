import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ImapFlow } from 'imapflow';
import { smtpTransport } from '../src/smtp.js';
import { getAccessToken, listTokens, loadToken, tokenFilePath, getAccountsDir } from '../src/token.js';

// Run explicitly with npm run test:live. Keep addresses, OAuth responses and
// all message data out of test reports, including on assertion failures.
const accounts = listTokens();
function run(email, command, ...args) {
  const result = spawnSync(process.execPath, ['src/cli.js', command, ...args], {
    env: { ...process.env, GMAIL_IMAP_MINT_ACCOUNT: email },
    encoding: 'utf8', timeout: 45000,
  });
  assert.equal(result.status, 0, `${command} failed`);
  if (command === 'search' || command === 'read') {
    assert.match(result.stderr, /^WARNING: built-in .+ deprecated[^\n]*\n$/);
  } else {
    assert.ok(!result.stderr, `${command} wrote unexpected diagnostics`);
  }
  try { return JSON.parse(result.stdout); }
  catch { assert.fail(`${command} did not return JSON`); }
}

test('the accounts CLI lists the local sign-ins without credentials', () => {
  assert.ok(accounts.length, 'Run login before running the live tests.');
  const listed = run('', 'accounts');
  assert.equal(listed.length, accounts.length);
  assert.ok(listed.every((row, i) => row.email === accounts[i].email));
  for (const row of listed) assert.deepEqual(Object.keys(row).sort(), ['email', 'expiry', 'expiryDate', 'scope']);
});

for (const [index, { email }] of accounts.entries()) {
  test(`Account ${index + 1} has a private token file and IMAP authorization`, () => {
    const record = loadToken(email);
    assert.ok(record.email === email && record.clientId && record.refreshToken);
    assert.ok(record.scope.split(' ').some((value) => value === 'https://mail.google.com/'));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(getAccountsDir()).mode & 0o777, 0o700);
      assert.equal(fs.statSync(tokenFilePath(email)).mode & 0o777, 0o600);
    }
  });

  test(`Account ${index + 1} can search and read without changing the seen flag`, { timeout: 150000 }, async (t) => {
    let accessToken;
    try {
      accessToken = await getAccessToken(email);
    } catch {
      assert.fail('OAuth refresh failed. Check login and connectivity.');
    }
    const client = new ImapFlow({
      host: 'imap.gmail.com', port: 993, secure: true, logger: false,
      auth: { user: email, accessToken }, connectionTimeout: 15000, socketTimeout: 30000,
    });
    client.on('error', () => client.close());
    try {
      await client.connect();
      const inbox = await client.mailboxOpen('INBOX', { readOnly: true });
      const matches = run(email, 'search', '--query', 'in:inbox', '--limit', '2');
      assert.ok(Array.isArray(matches) && matches.length <= 2, 'Invalid Gmail search page');
      if (matches.length === 2) assert.ok(matches[0].uid > matches[1].uid, 'Expected newest first');
      if (!matches.length) {
        assert.equal(inbox.exists, 0, 'Search missed a nonempty inbox');
        t.diagnostic('Empty inbox. No message available to read.');
        return;
      }

      const unread = run(email, 'search', '--unseen', '--limit', '1');
      const sample = unread[0] ?? matches[0];
      const flags = () => client.fetchOne(String(sample.uid), { flags: true }, { uid: true });
      const before = await flags();
      assert.ok(before?.flags, 'Sample disappeared before read');
      if (unread.length) assert.ok(!before.flags.has('\\Seen'), 'Unread search returned a read message');

      const read = run(email, 'read', '--uid', String(sample.uid), '--max-chars', '256');
      assert.ok(read.uid === sample.uid && read.subject === sample.subject, 'Read returned a different message');
      assert.ok(typeof read.text === 'string' && Array.from(read.text).length <= 256, 'Body limit was not respected');
      assert.equal(typeof read.truncated, 'boolean');
      const after = await flags();
      assert.ok(after?.flags, 'Sample disappeared after read');
      assert.equal(after.flags.has('\\Seen'), before.flags.has('\\Seen'), 'Reading changed the seen flag');
    } catch (err) {
      if (err.code === 'ERR_ASSERTION') throw err;
      assert.fail('Could not verify the live IMAP session. Check account access and connectivity.');
    } finally {
      try { await client.logout(); } catch { client.close(); }
    }
  });

  test(`Account ${index + 1} authenticates with Gmail SMTP without sending`, { timeout: 90000 }, async () => {
    let transport;
    try {
      transport = await smtpTransport(email);
      await transport.verify();
    } catch {
      assert.fail('SMTP authentication check failed. Check login and connectivity.');
    } finally {
      transport?.close();
    }
  });
}
