import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { getAccessToken, validateEmail } from './token.js';

async function withClient(account, fn, options = {}) {
  const user = validateEmail(account);
  const accessToken = await getAccessToken(user, options);
  const client = new ImapFlow({
    host: options.imapHost || 'imap.gmail.com',
    port: options.imapPort || 993,
    secure: true,
    auth: { user, accessToken },
    logger: false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    try { await client.logout(); } catch { client.close(); }
  }
}

function formatAddress(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return list.map((item) => (item.name ? `${item.name} <${item.address}>` : item.address)).join(', ');
}

export async function searchMail({ account, from, subject, text, since, unseen, limit = 10, ...options }) {
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
  const criteria = {};
  if (from) criteria.from = from;
  if (subject) criteria.subject = subject;
  if (text) criteria.text = text;
  if (since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('since must be YYYY-MM-DD');
    criteria.since = new Date(`${since}T00:00:00Z`);
  }
  if (unseen) criteria.seen = false;

  return await withClient(account, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = (await client.search(criteria, { uid: true })) || [];
      const newest = [...uids].map(Number).sort((a, b) => b - a).slice(0, safeLimit);
      if (!newest.length) return [];
      const results = [];
      for await (const msg of client.fetch(newest, { envelope: true }, { uid: true })) {
        results.push({
          uid: msg.uid,
          from: formatAddress(msg.envelope?.from),
          subject: msg.envelope?.subject || '',
          date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : null,
        });
      }
      return results.sort((a, b) => b.uid - a.uid);
    } finally {
      lock.release();
    }
  }, options);
}

export async function readMessage({ account, uid, maxChars = 50000, ...options }) {
  const numericUid = Number.parseInt(uid, 10);
  if (!Number.isInteger(numericUid) || numericUid < 1) throw new Error('uid must be a positive integer');
  const cap = Math.max(1, Number.parseInt(maxChars, 10) || 50000);

  return await withClient(account, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const msg = await client.fetchOne(String(numericUid), { source: true }, { uid: true });
      if (!msg || !msg.source) throw new Error(`Message UID ${numericUid} not found`);
      const parsed = await simpleParser(msg.source);
      let body = parsed.text || (parsed.html ? String(parsed.html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '');
      const truncated = body.length > cap;
      if (truncated) body = body.slice(0, cap);
      return {
        uid: numericUid,
        subject: parsed.subject || '',
        from: parsed.from?.text || '',
        to: Array.isArray(parsed.to) ? parsed.to.map((t) => t.text).join(', ') : (parsed.to?.text || ''),
        date: parsed.date ? new Date(parsed.date).toISOString() : null,
        text: body,
        truncated,
      };
    } finally {
      lock.release();
    }
  }, options);
}
