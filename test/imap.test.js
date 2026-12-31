import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { checkInbox, searchMail, readMessage } from '../src/imap.js';
import { tempHome, email, storeAccount } from '../test-support/helpers.js';

function message(uid, overrides = {}) {
  return {
    uid, threadId: '1801234567890123456', flags: new Set(),
    envelope: {
      from: [{ address: 'sam@example.com', name: 'Sam' }], to: [{ address: email }],
      subject: `Message ${uid}`, date: new Date('2026-10-06T17:00:00Z'),
    },
    bodyStructure: { type: 'text/plain' },
    ...overrides,
  };
}

// An injected ImapFlow transport records each operation and deliberately
// delivers FETCH responses in a different order than SEARCH.
function inbox(t, { messages = [], next = 10, validity = 7n } = {}) {
  tempHome(t);
  storeAccount();
  const events = [];
  const requests = [];
  const fetches = [];
  const downloads = [];
  let fetching = false;
  let config;
  const client = Object.assign(new EventEmitter(), {
    capabilities: new Map([['X-GM-EXT-1', true]]),
    mailbox: { uidValidity: validity, uidNext: next },
    async connect() { events.push('connect'); },
    async getMailboxLock(path, options) {
      events.push({ path, ...options });
      return { release() { events.push('release'); } };
    },
    async logout() { events.push('logout'); },
    close() { events.push('close'); },
    async search(criteria, options) {
      requests.push({ criteria, options });
      const [lo, hi] = criteria.uid ? criteria.uid.split(':').map(Number) : [1, Infinity];
      return messages.filter((m) => m.uid >= lo && m.uid <= hi && (criteria.seen !== false || !m.flags.has('\\Seen')))
        .map((m) => m.uid).reverse();
    },
    async *fetch(ids, query, options) {
      fetches.push({ ids, query, options });
      fetching = true;
      for (const m of messages) if (ids.includes(m.uid)) yield m;
      fetching = false;
    },
    async fetchOne(id, query, options) {
      fetches.push({ id, query, options });
      return messages.find((m) => m.uid === Number(id));
    },
    async download(id, part, options) {
      if (fetching) throw new Error('Nested download during fetch');
      downloads.push({ id, part, options });
      return { content: Readable.from([messages.find((m) => m.uid === Number(id)).text ?? 'Message body']) };
    },
  });
  const options = { account: email, createClient: (settings) => { config = settings; return client; } };
  return { client, options, events, requests, fetches, downloads, config: () => config };
}

test('check uses authenticated read-only INBOX access and fetches only the newest unread envelopes', async (t) => {
  const box = inbox(t, { messages: [message(4), message(7), message(1), message(9, { flags: new Set(['\\Seen']) })] });
  const first = await checkInbox({ ...box.options, limit: 2 });
  const config = box.config();
  assert.equal(config.host, 'imap.gmail.com');
  assert.equal(config.secure, true);
  assert.equal(config.logger, false);
  assert.deepEqual(config.auth, { user: email, accessToken: 'test-access' });
  assert.deepEqual(box.events, ['connect', { path: 'INBOX', readOnly: true }, 'release', 'logout']);
  assert.deepEqual(box.requests, [{ criteria: { uid: '1:9', seen: false }, options: { uid: true } }]);
  assert.deepEqual(box.fetches, [{
    ids: [7, 4], query: { envelope: true, flags: true, threadId: true }, options: { uid: true },
  }]);
  assert.deepEqual(box.downloads, []);
  assert.equal(first.mode, 'unread');
  assert.equal(first.matched, 3);
  assert.equal(first.uidValidity, '7');
  assert.equal(first.messages[0].threadId, '1801234567890123456');
  assert.equal(first.messages[0].unread, true);
  assert.deepEqual(first.messages.map((m) => m.uid), [7, 4]);
  assert.doesNotMatch(JSON.stringify(first), /test-access|test-refresh|Message body/);
  assert.ok(first.cursor.endsWith('.7.9'));
});

test('cursor drains bursts across UID gaps, including already read arrivals, with no duplicates', async (t) => {
  const messages = [message(3)];
  const box = inbox(t, { messages });
  const first = await checkInbox(box.options);
  messages.push(message(11), message(14), message(12, { flags: new Set(['\\Seen']) }), message(17));
  box.client.mailbox.uidNext = 18;
  const page = await checkInbox({ ...box.options, cursor: first.cursor, limit: 2 });
  assert.deepEqual(box.requests.at(-1).criteria, { uid: '10:17' });
  assert.equal(page.mode, 'new');
  assert.equal(page.matched, 4);
  assert.equal(page.moreNew, true);
  assert.deepEqual(page.messages.map((m) => m.uid), [11, 12]);
  assert.equal(page.messages[1].unread, false);
  messages.push(message(20));
  box.client.mailbox.uidNext = 21;
  const rest = await checkInbox({ ...box.options, cursor: page.cursor });
  assert.deepEqual(box.requests.at(-1).criteria, { uid: '13:20' });
  assert.deepEqual(rest.messages.map((m) => m.uid), [14, 17, 20]);
  assert.equal(rest.moreNew, false);
  const idle = await checkInbox({ ...box.options, cursor: rest.cursor });
  assert.equal(idle.cursor, rest.cursor);
  assert.equal(idle.matched, 0);
  assert.equal(box.requests.length, 3, 'never send a reversed UID range');
  assert.equal(box.fetches.length, 3);
});

test('UIDNEXT changes during a check cannot hide a concurrent arrival', async (t) => {
  const messages = [message(5)];
  const box = inbox(t, { messages });
  const original = box.client.search;
  box.client.search = async (...args) => {
    box.client.mailbox.uidNext = 12;
    messages.push(message(11));
    return original(...args);
  };
  const snapshot = await checkInbox(box.options);
  assert.deepEqual(snapshot.messages.map((m) => m.uid), [5]);
  box.client.search = original;
  const delta = await checkInbox({ ...box.options, cursor: snapshot.cursor });
  assert.deepEqual(delta.messages.map((m) => m.uid), [11]);
});

test('empty mailboxes create usable checkpoints and stale or foreign cursors fail closed', async (t) => {
  const box = inbox(t, { next: 1 });
  const { cursor, matched } = await checkInbox(box.options);
  assert.equal(matched, 0);
  assert.deepEqual(box.requests, []);
  assert.deepEqual(box.fetches, []);
  assert.deepEqual((await checkInbox({ ...box.options, cursor })).messages, []);
  await assert.rejects(checkInbox({ ...box.options, cursor, account: 'other@example.com' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(checkInbox({ ...box.options, cursor: 'not-a-cursor' }), { code: 'INVALID_ARGUMENT' });
  box.client.mailbox.uidValidity = 8n;
  await assert.rejects(checkInbox({ ...box.options, cursor }), { code: 'STALE_CURSOR' });
  await assert.rejects(readMessage({ ...box.options, uid: 1, uidValidity: '7' }), { code: 'STALE_CURSOR' });
  box.client.mailbox.uidNext = undefined;
  await assert.rejects(checkInbox(box.options), { code: 'IMAP_ERROR' });
  assert.equal(box.fetches.length, 0);
});

test('failed searches, missing FETCH rows and connection errors never produce an empty success', async (t) => {
  const box = inbox(t, { messages: [message(1)] });
  box.client.search = async () => false;
  await assert.rejects(checkInbox(box.options), { code: 'IMAP_ERROR' });
  box.client.search = async () => [1, 2];
  await assert.rejects(checkInbox(box.options), { code: 'INBOX_CHANGED', retryable: true });
  box.client.search = async () => {
    box.client.emit('error', Object.assign(new Error('private token'), { code: 'ECONNRESET' }));
    return [];
  };
  await assert.rejects(checkInbox(box.options), { code: 'IMAP_ERROR', retryable: true });
  assert.equal(box.events.filter((e) => e === 'release').length, 3);
  assert.equal(box.events.filter((e) => e === 'logout').length, 3);
});

test('connect and lock failures clean up, hide raw server details and classify authentication errors', async (t) => {
  const box = inbox(t);
  box.client.getMailboxLock = async () => { throw new Error('private-data'); };
  box.client.logout = async () => { throw new Error('logout failed'); };
  await assert.rejects(searchMail(box.options), (err) => {
    assert.equal(err.code, 'IMAP_ERROR');
    assert.doesNotMatch(err.message, /private-data/);
    return true;
  });
  assert.deepEqual(box.events, ['connect', 'close']);
  box.client.connect = async () => { throw Object.assign(new Error('private-data'), { authenticationFailed: true }); };
  await assert.rejects(checkInbox(box.options), { code: 'AUTH_FAILED' });
  assert.deepEqual(box.events, ['connect', 'close', 'close']);
});

test('search passes Gmail and IMAP filters, pages by UID and preserves the original JSON fields', async (t) => {
  const { options, requests, client, fetches } = inbox(t, { messages: [message(9), message(1), message(6)] });
  const args = {
    ...options, subject: 'Report', text: 'topics', since: '2024-02-29', before: '2024-03-12', unseen: true,
    query: 'has:attachment', from: 'sam', beforeUid: 9, threadId: '1801234567890123456', limit: 1,
  };
  assert.deepEqual(await searchMail(args), [{
    uid: 6, subject: 'Message 6', from: 'Sam <sam@example.com>', date: '2026-10-06T17:00:00.000Z',
  }]);
  assert.deepEqual(requests[0], {
    criteria: {
      subject: 'Report', text: 'topics', since: new Date('2024-02-29'), before: new Date('2024-03-12'), seen: false,
      gmraw: 'has:attachment', from: 'sam', uid: '1:8', threadId: '1801234567890123456',
    },
    options: { uid: true },
  });
  assert.deepEqual(fetches[0], { ids: [6], query: { envelope: true }, options: { uid: true } });
  assert.deepEqual(await searchMail({ ...options, beforeUid: 1 }), []);
  client.capabilities.clear();
  await assert.rejects(searchMail(args), { code: 'UNSUPPORTED_SEARCH' });
  assert.equal(requests.length, 1);
});

test('input validation rejects malformed IDs, limits and calendar dates before contacting Gmail', async (t) => {
  const { options, events } = inbox(t);
  for (const uid of [0, -1, '+4', '1.2', '3abc', '1:3', '1e2', 4294967296, undefined]) {
    await assert.rejects(readMessage({ ...options, uid }), { code: 'INVALID_ARGUMENT' });
  }
  for (const bad of [
    { limit: 0 }, { limit: '1e2' }, { limit: 101 }, { preview: true, limit: 11 },
    { since: '2026-02-29' }, { before: '2024-04-31' }, { before: '2026-1-1' },
    { since: '2025-05-01', before: '2025-04-01' }, { threadId: '12:99' }, { beforeUid: '*' },
  ]) {
    await assert.rejects(searchMail({ ...options, ...bad }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(readMessage({ ...options, uid: 1, maxChars: 50001 }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(events, []);
});

test('read fetches bounded inline plain text, skips files and attached messages, and preserves Unicode', async (t) => {
  const bodyStructure = { type: 'multipart/mixed', childNodes: [
    { type: 'text/plain', part: '1', disposition: 'attachment' },
    { type: 'text/plain', part: '2', parameters: { name: 'notes.txt' } },
    { type: 'message/rfc822', childNodes: [{ type: 'text/plain', part: '3.1' }] },
    { type: 'multipart/alternative', childNodes: [
      { type: 'text/html', part: '4.1' }, { type: 'text/plain', part: '4.2' },
    ] },
  ] };
  const box = inbox(t, { messages: [message(8, { bodyStructure, text: '🌻🌊Rest' })] });
  const result = await readMessage({ ...box.options, uid: '8', uidValidity: '7', maxChars: 2 });
  assert.deepEqual(result, {
    uid: 8, subject: 'Message 8', from: 'Sam <sam@example.com>', to: email,
    date: '2026-10-06T17:00:00.000Z', text: '🌻🌊', truncated: true,
  });
  assert.deepEqual(box.fetches, [{ id: '8', query: { envelope: true, bodyStructure: true }, options: { uid: true } }]);
  assert.deepEqual(box.downloads, [{ id: '8', part: '4.2', options: { uid: true, maxBytes: 16385, chunkSize: 16385 } }]);
  assert.deepEqual(box.events, ['connect', { path: 'INBOX', readOnly: true }, 'release', 'logout']);
});

test('previews are opt-in, bounded, converted to plain text after FETCH and omit scripts', async (t) => {
  const box = inbox(t, { messages: [
    message(2, { bodyStructure: { type: 'text/html' }, text: '<p>Tom &amp; Jo</p><script>private-data</script>' }),
    message(5, { text: 'a'.repeat(241) }),
  ] });
  const result = await searchMail({ ...box.options, preview: true });
  assert.equal(result[0].preview.length, 240);
  assert.equal(result[0].previewTruncated, true);
  assert.equal(result[1].preview, 'Tom & Jo');
  assert.equal(result[1].previewTruncated, false);
  assert.deepEqual(box.downloads.map((d) => d.part), ['TEXT', 'TEXT']);
});

test('handles missing headers, attachment-only messages, unavailable parts and deleted UIDs', async (t) => {
  const box = inbox(t, { messages: [
    message(5, { envelope: { date: 'not-a-date' }, bodyStructure: { type: 'application/pdf' } }),
    message(6),
  ] });
  assert.deepEqual(await readMessage({ ...box.options, uid: 5 }), {
    uid: 5, from: '', to: '', subject: '', date: null, text: '', truncated: false,
  });
  assert.deepEqual(box.downloads, []);
  await assert.rejects(readMessage({ ...box.options, uid: 10 }), { code: 'NOT_FOUND' });
  box.client.download = async () => ({});
  await assert.rejects(readMessage({ ...box.options, uid: 6 }), { code: 'NOT_FOUND' });
  assert.equal(box.events.at(-1), 'logout');
});
