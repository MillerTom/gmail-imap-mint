import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { getAccessToken, inboxAccount } from './token.js';

async function withInbox(account, options, fn) {
  const user = inboxAccount(account);
  const accessToken = await getAccessToken(user, options);
  const client = new ImapFlow({
    host: options.imapHost || 'imap.gmail.com',
    port: options.imapPort || 993,
    secure: true,
    auth: { user, accessToken },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 15000,
    socketTimeout: 30000,
  });
  let connectionError;
  client.on('error', (err) => { connectionError = err; });
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const result = await fn(client);
      if (connectionError) throw connectionError;
      return result;
    } finally {
      lock.release();
    }
  } catch (err) {
    if (err.authenticationFailed) throw new Error('IMAP authentication failed. Check account access and run login again.');
    throw new Error('IMAP request failed. Check the connection, Gmail access and search filters.', { cause: err });
  } finally {
    try { await client.logout(); } catch { client.close(); }
  }
}

function formatAddress(list) {
  if (!Array.isArray(list)) return '';
  return list.map((item) => (item.name ? `${item.name} <${item.address}>` : item.address)).join(', ');
}

function isoDate(value) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function integer(value, name, max) {
  if (!/^[1-9]\d*$/.test(String(value)) || Number(value) > max) {
    throw new RangeError(`${name} must be an integer from 1 to ${max}`);
  }
  return Number(value);
}

export async function searchMail({ account, from, subject, text, since, query, unseen, limit = 10, ...options }) {
  const count = integer(limit, 'limit', 100);
  const criteria = {};
  if (from) criteria.from = from;
  if (subject) criteria.subject = subject;
  if (text) criteria.text = text;
  if (query) criteria.gmraw = query;
  if (since) {
    const date = new Date(`${since}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || isoDate(date)?.slice(0, 10) !== since) {
      throw new RangeError('since must be a valid YYYY-MM-DD date');
    }
    criteria.since = date;
  }
  if (unseen) criteria.seen = false;

  return withInbox(account, options, async (client) => {
    const uids = await client.search(criteria, { uid: true });
    // ImapFlow returns false on a failed SEARCH. Only [] means no matches.
    if (!Array.isArray(uids)) throw new Error('IMAP search failed');
    const newest = uids.sort((a, b) => b - a).slice(0, count);
    if (!newest.length) return [];
    const results = [];
    for await (const msg of client.fetch(newest, { envelope: true }, { uid: true })) {
      results.push({
        uid: msg.uid,
        from: formatAddress(msg.envelope?.from),
        subject: msg.envelope?.subject || '',
        date: isoDate(msg.envelope?.date),
      });
    }
    return results.sort((a, b) => b.uid - a.uid);
  });
}

export async function readMessage({ account, uid, maxChars = 50000, ...options }) {
  const numericUid = integer(uid, 'uid', 4294967295);
  const cap = integer(maxChars, 'max-chars', 50000);
  const msg = await withInbox(account, options, (client) =>
    client.fetchOne(String(numericUid), { source: true }, { uid: true })
  );
  if (!msg?.source) throw new Error(`Message UID ${numericUid} not found`);
  const parsed = await simpleParser(msg.source, { skipTextToHtml: true });
  const body = parsed.text || '';
  // Preserve whole Unicode characters at the requested boundary.
  let end = 0;
  let count = 0;
  for (const char of body) {
    if (count++ >= cap) break;
    end += char.length;
  }
  return {
    uid: numericUid,
    subject: parsed.subject || '',
    from: parsed.from?.text || '',
    to: Array.isArray(parsed.to) ? parsed.to.map((t) => t.text).join(', ') : (parsed.to?.text || ''),
    date: isoDate(parsed.date),
    text: body.slice(0, end),
    truncated: body.length > end,
  };
}
