import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAIL_SCOPE = 'https://mail.google.com/';
const EMAIL_RE = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]+$/;

export function validateEmail(email) {
  if (typeof email !== 'string') throw new Error('Account email must be a string');
  const normalized = email.trim().toLowerCase();
  if (!EMAIL_RE.test(normalized) || normalized.length > 254 || normalized.includes('..')) {
    throw new Error('Invalid account email address');
  }
  return normalized;
}

export function getHomeDir() {
  return process.env.GMAIL_IMAP_MINT_HOME || path.join(os.homedir(), '.config', 'gmail-imap-mint');
}

export function getAccountsDir() {
  return path.join(getHomeDir(), 'accounts');
}

export function tokenFilePath(email) {
  const hash = crypto.createHash('sha256').update(validateEmail(email)).digest('hex');
  return path.join(getAccountsDir(), `${hash}.json`);
}

export function saveToken(record) {
  if (!record?.email) throw new Error('Token record requires an email');
  const filePath = tokenFilePath(record.email);
  const dir = getAccountsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const payload = { ...record, email: validateEmail(record.email), updatedAt: Date.now() };
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  return filePath;
}

function readRecord(filePath) {
  const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const email = validateEmail(record.email);
  if (tokenFilePath(email) !== filePath) throw new Error('Stored account does not match its file');
  return { ...record, email };
}

export function loadToken(email) {
  const filePath = tokenFilePath(email);
  try {
    return readRecord(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`No stored token for ${validateEmail(email)}. Run login first.`);
    }
    throw new Error('Cannot read the stored account. Check permissions or run login again.');
  }
}

export function listTokens() {
  const dir = getAccountsDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    .map((name) => {
      try {
        const rec = readRecord(path.join(dir, name));
        const expiryDate = Number.isFinite(rec.expiryDate) ? rec.expiryDate : null;
        const scope = typeof rec.scope === 'string' ? rec.scope : '';
        return { email: rec.email, scope, expiryDate, expiry: expiryDate ? new Date(expiryDate).toISOString() : null };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.email.localeCompare(b.email));
}

// Only inbox commands may infer an account. Sending always needs --account.
export function inboxAccount(account) {
  const requested = account ?? process.env.GMAIL_IMAP_MINT_ACCOUNT;
  if (requested !== undefined) return validateEmail(requested);
  const accounts = listTokens();
  if (!accounts.length) throw new Error('No accounts found. Run login first.');
  if (accounts.length > 1) throw new Error('Multiple accounts found. Choose --account or set GMAIL_IMAP_MINT_ACCOUNT.');
  return accounts[0].email;
}

export async function googleClient({ clientId, clientSecret }, signal) {
  // Listing accounts and previewing a send need no OAuth client.
  const { OAuth2Client } = await import('google-auth-library');
  return new OAuth2Client({
    clientId, clientSecret,
    eagerRefreshThresholdMillis: 60000,
    transporterOptions: {
      fetchImplementation: globalThis.fetch,
      redirect: 'error', timeout: 30000, signal,
      retryConfig: { retry: 0 },
    },
  });
}

export function tokenFields(tokens, previous = {}) {
  const {
    access_token: accessToken, expiry_date: expiryDate,
    refresh_token: refreshToken = previous.refreshToken, scope = previous.scope,
  } = tokens ?? {};
  if (typeof accessToken !== 'string' || !accessToken || !Number.isFinite(expiryDate) || expiryDate <= Date.now()) {
    throw new Error('Invalid OAuth token response. Stored credentials were left unchanged.');
  }
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw new Error('Missing or invalid refresh token. Revoke prior access or retry login.');
  }
  // OAuth scope values are case-sensitive tokens separated by ASCII spaces.
  const granted = new Set(typeof scope === 'string' ? scope.split(' ') : []);
  if (!granted.has(MAIL_SCOPE)) {
    throw new Error('Google did not grant Gmail IMAP access. Run login again and review the requested permissions.');
  }
  return { accessToken, expiryDate, refreshToken, scope };
}

export async function getAccessToken(email) {
  const record = loadToken(email);
  if (!record.refreshToken || !record.clientId) {
    throw new Error('Missing refresh credentials. Please run login again for this account.');
  }
  const client = await googleClient(record);
  // The SDK treats an absent or zero expiry as non-expiring.
  const hasExpiry = Number.isFinite(record.expiryDate) && record.expiryDate > 0;
  client.setCredentials({
    access_token: hasExpiry && typeof record.accessToken === 'string' ? record.accessToken : undefined,
    expiry_date: record.expiryDate,
    refresh_token: record.refreshToken,
  });
  // Copy the emitted grant before the SDK restores the previous refresh token.
  let grant;
  client.once('tokens', (tokens) => { grant = { ...tokens }; });
  try {
    const { token } = await client.getAccessToken();
    if (!grant) return token;
  } catch (err) {
    if (err.response?.data?.error === 'invalid_grant') {
      throw new Error('OAuth refresh failed (invalid_grant). Please run login again for this account.');
    }
    if (!err.response) throw new Error('Unable to refresh OAuth token. Check the connection and retry.');
    throw new Error('OAuth token refresh failed. Check your OAuth client configuration.');
  }
  const updated = tokenFields(grant, record);
  saveToken({ ...record, ...updated });
  return updated.accessToken;
}
