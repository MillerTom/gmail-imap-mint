import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

// An isolated, deterministic mailbox for trying the real check/read path
// without a Google account. Only available with the explicit --demo flag.
const mail = [
  { uid: 41, from: 'kai@example.com', subject: 'Release notes', text: 'The release notes are ready for review. Please send edits by Friday.' },
  { uid: 42, from: 'sam@example.com', subject: 'Design review moved', text: 'The design review moved to Thursday at 14:00 UTC. The agenda is unchanged.' },
];
const account = 'demo@example.com';

function message({ uid, from, subject }) {
  return {
    uid, flags: new Set(), threadId: String(1000 + uid),
    envelope: {
      from: [{ address: from }], to: [{ address: account }], subject,
      date: new Date(Date.UTC(2026, 4, 13, uid - 30)),
    },
    bodyStructure: { type: 'text/plain' },
  };
}

export function demoInbox() {
  return {
    account,
    getAccessToken: async () => null,
    createClient: () => Object.assign(new EventEmitter(), {
      mailbox: { uidValidity: 1n, uidNext: 43 },
      connect() {},
      logout() {},
      getMailboxLock: () => ({ release() {} }),
      search({ uid }) {
        const [low, high] = uid.split(':').map(Number);
        return mail.map((m) => m.uid).filter((id) => low <= id && id <= high);
      },
      *fetch(ids) {
        for (const item of mail) if (ids.includes(item.uid)) yield message(item);
      },
      fetchOne(id) {
        const item = mail.find((m) => m.uid === Number(id));
        return item && message(item);
      },
      download(id) {
        return { content: Readable.from([mail.find((m) => m.uid === Number(id)).text]) };
      },
    }),
  };
}
