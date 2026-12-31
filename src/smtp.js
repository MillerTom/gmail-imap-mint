import nodemailer from 'nodemailer';
import { getAccessToken, validateEmail } from './token.js';

export async function sendMail({ account, to, subject, text = '', replyTo, dryRun = false }, options = {}) {
  const from = validateEmail(account);
  const toList = (Array.isArray(to) ? to : String(to ?? '').split(',')).map((s) => s.trim()).filter(Boolean);
  if (!toList.length) throw new Error('At least one recipient is required');
  if ([...toList, subject, replyTo].some((header) => /[\r\n\0]/.test(header))) {
    throw new Error('Mail headers must be single lines');
  }
  if (dryRun) return { dryRun: true, from, to: toList, subject, bodyChars: text.length };

  const accessToken = await getAccessToken(from, options);
  const createTransport = options.createTransport || nodemailer.createTransport;
  const transporter = createTransport({
    host: options.smtpHost || 'smtp.gmail.com',
    port: options.smtpPort || 465,
    secure: true,
    auth: { type: 'OAuth2', user: from, accessToken },
    disableFileAccess: true,
    disableUrlAccess: true,
  });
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
