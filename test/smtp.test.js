import test from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { sendMail, smtpTransport } from '../src/smtp.js';
import { email, storeAccount, tempHome } from '../test-support/helpers.js';

const message = {
  account: 'ALICE@example.com', to: 'bob@example.com, carol@example.com',
  subject: 'Plan', text: 'Line 1\nLine 2', replyTo: 'alice+reply@example.com',
};

test('dry-run needs no token, creates no transport and does not print the body', async (t) => {
  tempHome(t);
  t.mock.method(nodemailer, 'createTransport', () => assert.fail('opened a transport'));
  const result = await sendMail({ ...message, dryRun: true });
  assert.deepEqual(result, {
    dryRun: true, from: email, to: ['bob@example.com', 'carol@example.com'],
    subject: message.subject, bodyChars: 13,
  });
});

test('the Nodemailer Gmail preset uses authenticated SMTP over TLS', async (t) => {
  tempHome(t);
  storeAccount();
  const transport = await smtpTransport(email);
  t.after(() => transport.close());
  const config = transport.transporter.options;
  assert.equal(config.host, 'smtp.gmail.com');
  assert.equal(config.port, 465);
  assert.equal(config.secure, true);
  assert.equal(config.forceAuth, true);
});

test('SMTP uses OAuth and an explicit sender, then closes the transport', async (t) => {
  tempHome(t);
  storeAccount();
  const close = t.mock.fn();
  const deliver = t.mock.fn(async ({ to }) => ({
    accepted: [to[0]], rejected: [to[1]], messageId: 'sent-id',
  }));
  const transport = t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: deliver, close }));
  const result = await sendMail(message);
  const [config] = transport.mock.calls[0].arguments;
  assert.deepEqual(config.auth, { type: 'OAuth2', user: email, accessToken: 'test-access' });
  assert.equal(config.disableFileAccess, true);
  assert.equal(config.disableUrlAccess, true);
  assert.equal(close.mock.callCount(), 1);
  const [payload] = deliver.mock.calls[0].arguments;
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
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  t.mock.method(nodemailer, 'createTransport', () => stream);
  const result = await sendMail(message);
  assert.match(result.messageId, /@example\.com>/);
});

test('failed SMTP delivery closes transport, redacts the server error and discourages automatic retries', async (t) => {
  tempHome(t);
  storeAccount();
  const close = t.mock.fn();
  const deliver = t.mock.fn(async () => { throw new Error('private-data'); });
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: deliver, close }));
  await assert.rejects(sendMail(message), (err) => {
    assert.match(err.message, /Check Sent Mail/);
    assert.doesNotMatch(err.message, /private-data/);
    return true;
  });
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test('missing recipients and multiline headers fail even in dry-run', async () => {
  for (const bad of [{ to: ' , ' }, { to: 'bob@example.com\r\nBcc: other@example.com' }, { subject: 'a\nb' }, { replyTo: 'a\0b' }]) {
    await assert.rejects(sendMail({ ...message, ...bad, dryRun: true }), /recipient|headers/);
  }
});
