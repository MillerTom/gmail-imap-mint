import test from 'node:test';
import assert from 'node:assert/strict';
import { ImapFlow } from 'imapflow';
import { readMessage, searchMail } from '../src/imap.js';
import { email, storeAccount, tempHome } from '../test-support/helpers.js';

// Mock only network methods. Use the installed mailparser for real MIME data.
function imap(t) {
  tempHome(t);
  storeAccount();
  const release = t.mock.fn();
  const connect = t.mock.method(ImapFlow.prototype, 'connect', async () => {});
  const lock = t.mock.method(ImapFlow.prototype, 'getMailboxLock', async () => ({ release }));
  const logout = t.mock.method(ImapFlow.prototype, 'logout', async () => {});
  return { connect, lock, release, logout };
}

test('search passes native Gmail and IMAP criteria, limits before fetch and restores newest-first order', async (t) => {
  const { lock, release, logout } = imap(t);
  const search = t.mock.method(ImapFlow.prototype, 'search', async () => [2, 15, 9]);
  const fetch = t.mock.method(ImapFlow.prototype, 'fetch', async function* () {
    yield { uid: 9 };
    yield { uid: 15, envelope: {
      from: [{ name: 'Sam', address: 'sam@example.com' }],
      subject: 'Plan', date: new Date('2026-05-12T12:00:00Z'),
    } };
  });
  const rows = await searchMail({
    account: email, from: 'sam', query: 'has:attachment newer_than:7d',
    subject: 'Plan', text: 'review', since: '2024-02-29', unseen: true, limit: '2',
  });
  assert.deepEqual(lock.mock.calls[0].arguments, ['INBOX', { readOnly: true }]);
  assert.deepEqual(search.mock.calls[0].arguments, [{
    from: 'sam', gmraw: 'has:attachment newer_than:7d', subject: 'Plan',
    text: 'review', since: new Date('2024-02-29'), seen: false,
  }, { uid: true }]);
  assert.deepEqual(fetch.mock.calls[0].arguments, [[15, 9], { envelope: true }, { uid: true }]);
  assert.deepEqual(rows, [
    { uid: 15, from: 'Sam <sam@example.com>', subject: 'Plan', date: '2026-05-12T12:00:00.000Z' },
    { uid: 9, from: '', subject: '', date: null },
  ]);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(logout.mock.callCount(), 1);
});

test('empty results and failed searches are distinct, and both release the mailbox', async (t) => {
  const { release, logout } = imap(t);
  const search = t.mock.method(ImapFlow.prototype, 'search', async () => []);
  assert.deepEqual(await searchMail({ account: email }), []);
  search.mock.mockImplementation(async () => false);
  await assert.rejects(searchMail({ account: email }), /IMAP request failed/);
  assert.equal(release.mock.callCount(), 2);
  assert.equal(logout.mock.callCount(), 2);
});

test('read uses a UID in a read-only mailbox and decodes MIME without returning the attachment', async (t) => {
  const { lock, release } = imap(t);
  const source = Buffer.from([
    'From: Sam <sam@example.com>', 'To: alice@example.com', 'Subject: =?UTF-8?Q?Caf=C3=A9?=',
    'Date: Fri, 8 May 2026 14:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=part', '',
    '--part', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from('Hi 🌻 team').toString('base64'), '--part', 'Content-Type: text/plain; name=private.txt',
    'Content-Disposition: attachment; filename=private.txt', '', 'private contents', '--part--', '',
  ].join('\r\n'));
  const fetchOne = t.mock.method(ImapFlow.prototype, 'fetchOne', async () => ({ source }));
  const msg = await readMessage({ account: email, uid: '42', maxChars: 4 });
  assert.deepEqual(lock.mock.calls[0].arguments, ['INBOX', { readOnly: true }]);
  assert.deepEqual(fetchOne.mock.calls[0].arguments, ['42', { source: true }, { uid: true }]);
  assert.deepEqual(msg, {
    uid: 42, subject: 'Café', from: '"Sam" <sam@example.com>', to: email,
    date: '2026-05-08T14:00:00.000Z', text: 'Hi 🌻', truncated: true,
  });
  const full = await readMessage({ account: email, uid: 42 });
  assert.equal(full.text.trim(), 'Hi 🌻 team');
  assert.equal(full.truncated, false);
  assert.doesNotMatch(JSON.stringify(full), /private/);
  assert.equal(release.mock.callCount(), 2);
});

test('HTML-only mail is plain text and missing UIDs fail cleanly', async (t) => {
  imap(t);
  const source = Buffer.from('To: sam@example.com\r\nTo: kai@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Tom &amp; Jo</p><script>private</script>');
  const fetchOne = t.mock.method(ImapFlow.prototype, 'fetchOne', async () => ({ source }));
  const mail = await readMessage({ account: email, uid: 2 });
  assert.equal(mail.text.trim(), 'Tom & Jo');
  assert.equal(mail.to, 'sam@example.com, kai@example.com');
  assert.equal(mail.date, null);
  fetchOne.mock.mockImplementation(async () => false);
  await assert.rejects(readMessage({ account: email, uid: 2 }), /UID 2 not found/);
});

test('authentication failure hides sensitive server responses', async (t) => {
  const { connect, logout } = imap(t);
  connect.mock.mockImplementation(async () => { throw Object.assign(new Error('private-value'), { authenticationFailed: true }); });
  await assert.rejects(searchMail({ account: email }), (err) => {
    assert.match(err.message, /login again/);
    assert.doesNotMatch(err.message, /private-value/);
    return true;
  });
  assert.equal(logout.mock.callCount(), 1);
});

test('a dropped connection during SEARCH never looks like an empty inbox', async (t) => {
  const { release, logout } = imap(t);
  t.mock.method(ImapFlow.prototype, 'search', async function () {
    this.emit('error', new Error('connection dropped'));
    return [];
  });
  await assert.rejects(searchMail({ account: email }), /IMAP request failed/);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(logout.mock.callCount(), 1);
});

test('invalid limits, calendar dates and nondecimal UIDs fail before connecting', async (t) => {
  const { connect } = imap(t);
  for (const uid of ['1:2', '12a', '1e2', '-1', 0, 4294967296]) {
    await assert.rejects(readMessage({ account: email, uid }), RangeError);
  }
  for (const args of [{ limit: '5oops' }, { limit: '0' }, { limit: '101' }, { since: '2026-02-29' }, { since: '05/12' }]) {
    await assert.rejects(searchMail({ account: email, ...args }), RangeError);
  }
  await assert.rejects(readMessage({ account: email, uid: 2, maxChars: 50001 }), RangeError);
  assert.equal(connect.mock.callCount(), 0);
});
