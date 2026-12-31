import test from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { sendMail } from '../src/smtp.js';
import { email, storeAccount, tempHome } from '../test-support/helpers.js';

const message = {
  account: 'ALICE@example.com', to: 'bob@example.com, carol@example.com',
  subject: 'Plan', text: 'Line 1\nLine 2', replyTo: 'alice+reply@example.com',
};

test('dry-run needs no token, creates no transport and does not print the body', async (t) => {
  tempHome(t);
  const result = await sendMail({ ...message, dryRun: true }, {
    createTransport: () => assert.fail('opened a transport'),
    fetchImpl: () => assert.fail('contacted OAuth'),
  });
  assert.deepEqual(result, {
    dryRun: true, from: email, to: ['bob@example.com', 'carol@example.com'],
    subject: message.subject, bodyChars: 13,
  });
});

test('SMTP uses TLS, OAuth and an explicit sender, then closes the transport', async (t) => {
  tempHome(t);
  storeAccount();
  let closed = false;
  let payload;
  const result = await sendMail(message, {
    createTransport(config) {
      assert.equal(config.host, 'smtp.gmail.com');
      assert.equal(config.port, 465);
      assert.equal(config.secure, true);
      assert.deepEqual(config.auth, { type: 'OAuth2', user: email, accessToken: 'test-access' });
      assert.equal(config.disableFileAccess, true);
      assert.equal(config.disableUrlAccess, true);
      return {
        async sendMail(data) {
          payload = data;
          return { accepted: [data.to[0]], rejected: [data.to[1]], messageId: 'sent-id' };
        },
        close() { closed = true; },
      };
    },
  });
  assert.equal(closed, true);
  assert.deepEqual(payload, {
    from: email, to: ['bob@example.com', 'carol@example.com'],
    subject: message.subject, text: message.text, replyTo: message.replyTo,
  });
  assert.deepEqual(result, {
    dryRun: false, from: email, to: payload.to, accepted: ['bob@example.com'],
    rejected: ['carol@example.com'], messageId: 'sent-id',
  });
});

test('installed Nodemailer composes mail using its offline stream transport', async (t) => {
  tempHome(t);
  storeAccount();
  const result = await sendMail(message, {
    createTransport: () => nodemailer.createTransport({ streamTransport: true, buffer: true }),
  });
  assert.match(result.messageId, /@example\.com>/);
});

test('failed SMTP delivery closes transport, redacts the server error and discourages automatic retries', async (t) => {
  tempHome(t);
  storeAccount();
  let closed = false;
  await assert.rejects(sendMail(message, {
    createTransport: () => ({
      sendMail: async () => { throw Object.assign(new Error('private-data'), { code: 'ECONNRESET' }); },
      close() { closed = true; },
    }),
  }), (err) => {
    assert.equal(err.code, 'SMTP_ERROR');
    assert.equal(err.retryable, false);
    assert.doesNotMatch(err.message, /private-data/);
    return true;
  });
  assert.equal(closed, true);
});

test('missing recipients and multiline headers fail even in dry-run', async () => {
  for (const bad of [{ to: ' , ' }, { to: 'bob@example.com\r\nBcc: other@example.com' }, { subject: 'a\nb' }, { replyTo: 'a\0b' }]) {
    await assert.rejects(sendMail({ ...message, ...bad, dryRun: true }), { code: 'INVALID_ARGUMENT' });
  }
});
