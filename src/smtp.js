import { getAccessToken, validateEmail } from './token.js';

export async function smtpTransport(user) {
  const accessToken = await getAccessToken(user);
  const { default: nodemailer } = await import('nodemailer');
  return nodemailer.createTransport({
    service: 'Gmail',
    forceAuth: true,
    auth: { type: 'OAuth2', user, accessToken },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

export async function sendMail({ account, to, subject, text = '', replyTo, dryRun = false }) {
  const from = validateEmail(account);
  const toList = (Array.isArray(to) ? to : String(to ?? '').split(',')).map((s) => s.trim()).filter(Boolean);
  if (!toList.length) throw new Error('At least one recipient is required');
  if ([...toList, subject, replyTo].some((header) => /[\r\n\0]/.test(header))) {
    throw new Error('Mail headers must be single lines');
  }
  if (dryRun) return { dryRun: true, from, to: toList, subject, bodyChars: text.length };

  const transporter = await smtpTransport(from);
  try {
    const info = await transporter.sendMail({
      from,
      to: toList,
      subject,
      text,
      ...(replyTo ? { replyTo } : {}),
    });
    return {
      dryRun: false,
      from,
      to: toList,
      accepted: info.accepted,
      rejected: info.rejected,
      messageId: info.messageId,
    };
  } catch (err) {
    throw new Error('SMTP failed. Check Sent Mail before retrying to avoid duplicate delivery.', { cause: err });
  } finally {
    transporter.close();
  }
}
