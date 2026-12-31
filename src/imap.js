import { ImapFlow } from 'imapflow';
import { accountKey, getAccessToken, inboxAccount } from './token.js';
import { invalid, mailError, MintError } from './errors.js';
import { messageText } from './body.js';

const MAX_UID = 4294967295;
const INBOX = 'INBOX';

function integer(value, name, max = MAX_UID) {
  if (!/^[1-9]\d*$/.test(String(value)) || Number(value) > max) {
    throw invalid(`${name} must be an integer from 1 to ${max}.`);
  }
  return Number(value);
}

function day(value, name) {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw invalid(`${name} must be a valid YYYY-MM-DD date.`);
  }
  return date;
}

async function withInbox(user, options, fn) {
  const accessToken = await (options.getAccessToken || getAccessToken)(user, options);
  const createClient = options.createClient || ((config) => new ImapFlow(config));
  const client = createClient({
    host: options.imapHost || 'imap.gmail.com',
    port: options.imapPort || 993,
    secure: true,
    auth: { user, accessToken },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });

  let connectionError;
  client.on('error', (err) => { connectionError = err; });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const lock = await client.getMailboxLock(INBOX, { readOnly: true });
    try {
      const result = await fn(client);
      if (connectionError) throw connectionError;
      return result;
    } finally {
      lock.release();
    }
  } catch (err) {
    throw mailError(connectionError ?? err, 'IMAP');
  } finally {
    if (connected) {
      try { await client.logout(); } catch { client.close(); }
    } else client.close();
  }
}

function formatAddress(list = []) {
  return list.filter((item) => item.address).map((item) =>
    item.name ? `${item.name} <${item.address}>` : item.address
  ).join(', ');
}

function summary({ uid, envelope }) {
  const date = envelope?.date ? new Date(envelope.date) : null;
  return {
    uid,
    from: formatAddress(envelope?.from),
    subject: envelope?.subject || '',
    date: date && Number.isFinite(date.getTime()) ? date.toISOString() : null,
  };
}

async function matchingUids(client, criteria) {
  const found = await client.search(criteria, { uid: true });
  // ImapFlow can return false for a rejected SEARCH. It is unsafe to report
  // an empty inbox or advance a checkpoint in that case.
  if (!Array.isArray(found)) throw new MintError('IMAP_ERROR', 'Gmail search failed. Check the query and retry.');
  return found.sort((a, b) => a - b);
}

async function summaries(client, uids, { preview, details = false }) {
  if (!uids.length) return [];
  const query = { envelope: true };
  if (details) Object.assign(query, { flags: true, threadId: true });
  if (preview) query.bodyStructure = true;

  // FETCH order is server-defined. Drain it before issuing another IMAP
  // command (such as a preview download) to avoid blocking the connection.
  const messages = new Map();
  for await (const message of client.fetch(uids, query, { uid: true })) {
    messages.set(message.uid, message);
  }
  const results = [];
  for (const uid of uids) {
    const msg = messages.get(uid);
    if (!msg) {
      throw new MintError('INBOX_CHANGED', 'Inbox changed during the fetch. Retry with the same cursor.', { retryable: true });
    }
    const item = summary(msg);
    if (details) {
      item.unread = !msg.flags?.has('\\Seen');
      item.threadId = msg.threadId ? String(msg.threadId) : null;
    }
    if (preview) {
      const { text, truncated } = await messageText(client, msg, 240);
      item.preview = text.replace(/\s+/g, ' ').trim();
      item.previewTruncated = truncated;
    }
    results.push(item);
  }
  return results;
}

export async function searchMail({
  account, from, subject, text, since, before, query, unseen, beforeUid, threadId,
  limit = 10, preview = false, ...options
}) {
  const count = integer(limit, 'limit', preview ? 10 : 100);
  const criteria = {};
  if (from) criteria.from = from;
  if (subject) criteria.subject = subject;
  if (text) criteria.text = text;
  if (query) criteria.gmraw = query;
  if (since) criteria.since = day(since, 'since');
  if (before) criteria.before = day(before, 'before');
  if (since && before && since >= before) throw invalid('since must be earlier than before.');
  if (unseen) criteria.seen = false;
  if (threadId !== undefined) {
    if (!/^[1-9]\d{0,19}$/.test(threadId)) throw invalid('thread-id must be a positive decimal Gmail thread ID.');
    criteria.threadId = String(threadId);
  }
  const upper = beforeUid === undefined ? undefined : integer(beforeUid, 'before-uid') - 1;
  if (upper) criteria.uid = `1:${upper}`;

  return withInbox(inboxAccount(account), options, async (client) => {
    if (upper === 0) return [];
    if ((query || threadId) && !client.capabilities.has('X-GM-EXT-1')) {
      throw new MintError('UNSUPPORTED_SEARCH', 'This search requires Gmail IMAP extensions.');
    }
    const uids = await matchingUids(client, criteria);
    return summaries(client, uids.slice(-count).reverse(), { preview });
  });
}

// The cursor is a checkpoint, not a credential. Bind it to the account and
// IMAP UIDVALIDITY so a reset cannot silently skip or misidentify mail.
function parseCursor(cursor, prefix) {
  const parts = typeof cursor === 'string' && cursor.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1' || parts[1] !== prefix || !/^(0|[1-9]\d{0,9})$/.test(parts[3]) || +parts[3] > MAX_UID) {
    throw invalid('Invalid cursor for this account. Run check without --cursor for a fresh snapshot.');
  }
  return { uidValidity: String(integer(parts[2], 'cursor UIDVALIDITY')), last: Number(parts[3]) };
}

export async function checkInbox({ account, cursor, limit = 10, preview = false, ...options } = {}) {
  const count = integer(limit, 'limit', preview ? 10 : 100);
  const user = inboxAccount(account);
  const prefix = accountKey(user).slice(0, 16);
  const previous = cursor === undefined ? null : parseCursor(cursor, prefix);

  return withInbox(user, options, async (client) => {
    const uidValidity = String(client.mailbox.uidValidity);
    const next = client.mailbox.uidNext;
    if (!Number.isInteger(next) || next < 1 || next > MAX_UID || !/^[1-9]\d*$/.test(uidValidity)) {
      throw new MintError('IMAP_ERROR', 'The server did not provide a valid inbox checkpoint.');
    }
    // Snapshot the upper bound before SEARCH. A message arriving after this
    // point belongs to the next poll, even if the server updates UIDNEXT.
    const high = next - 1;
    if (previous && (previous.uidValidity !== uidValidity || previous.last > high)) {
      throw new MintError('STALE_CURSOR', 'Inbox identifiers changed. Run check without --cursor for a fresh snapshot.');
    }
    const low = previous ? previous.last + 1 : 1;
    const criteria = { uid: `${low}:${high}` };
    if (!previous) criteria.seen = false;
    // Avoid reversed IMAP ranges (e.g. 9:8 matches both endpoints).
    const matches = low > high ? [] : await matchingUids(client, criteria);
    const page = previous ? matches.slice(0, count) : matches.slice(-count).reverse();
    const messages = await summaries(client, page, { preview, details: true });
    const moreNew = Boolean(previous && matches.length > count);
    const last = moreNew ? page.at(-1) : high;
    return {
      account: user, mailbox: INBOX, uidValidity,
      mode: previous ? 'new' : 'unread',
      matched: matches.length, messages, moreNew,
      cursor: `v1.${prefix}.${uidValidity}.${last}`,
    };
  });
}

export async function readMessage({ account, uid, uidValidity, maxChars = 50000, ...options }) {
  const id = integer(uid, 'uid');
  const cap = integer(maxChars, 'max-chars', 50000);
  if (uidValidity !== undefined) integer(uidValidity, 'uid-validity');
  return withInbox(inboxAccount(account), options, async (client) => {
    if (uidValidity !== undefined && String(client.mailbox.uidValidity) !== String(uidValidity)) {
      throw new MintError('STALE_CURSOR', 'Inbox identifiers changed. Check the inbox again before reading.');
    }
    const msg = await client.fetchOne(String(id), { envelope: true, bodyStructure: true }, { uid: true });
    if (!msg || msg.uid !== id) throw new MintError('NOT_FOUND', `Message UID ${id} not found.`);
    return { ...summary(msg), to: formatAddress(msg.envelope?.to), ...await messageText(client, msg, cap) };
  });
}
