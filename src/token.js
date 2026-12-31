import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { invalid, MintError } from './errors.js';

export const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EMAIL_RE = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]+$/;

export function validateEmail(email) {
  if (typeof email !== 'string') throw invalid('Account email must be a string');
  const normalized = email.trim().toLowerCase();
  if (!EMAIL_RE.test(normalized) || normalized.length > 254 || normalized.includes('..')) {
    throw invalid('Invalid account email address');
  }
  return normalized;
}

export function getHomeDir() {
  return process.env.GMAIL_IMAP_MINT_HOME || path.join(os.homedir(), '.config', 'gmail-imap-mint');
}

export function getAccountsDir() {
  return path.join(getHomeDir(), 'accounts');
}

export function accountKey(email) {
  return crypto.createHash('sha256').update(validateEmail(email)).digest('hex');
}

export function tokenFilePath(email) {
  return path.join(getAccountsDir(), `${accountKey(email)}.json`);
}

export function saveToken(record) {
  if (!record?.email) throw invalid('Token record requires an email');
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
  if (tokenFilePath(email) !== filePath) throw invalid('Stored account does not match its file');
  return { ...record, email };
}

export function loadToken(email) {
  const filePath = tokenFilePath(email);
  try {
    return readRecord(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new MintError('LOGIN_REQUIRED', `No stored token for ${validateEmail(email)}. Run login first.`);
    }
    throw new MintError('ACCOUNT_ERROR', 'Cannot read the stored account. Check permissions or run login again.');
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
  if (!accounts.length) throw new MintError('LOGIN_REQUIRED', 'No accounts found. Run login first.');
  if (accounts.length > 1) throw new MintError('ACCOUNT_REQUIRED', 'Multiple accounts found. Choose --account or set GMAIL_IMAP_MINT_ACCOUNT.');
  return accounts[0].email;
}

export async function getAccessToken(email, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const tokenUrl = options.tokenUrl || process.env.GMAIL_IMAP_MINT_TOKEN_URL || DEFAULT_TOKEN_URL;
  const record = loadToken(email);
  if (record.accessToken && record.expiryDate - 60000 > Date.now()) {
    return record.accessToken;
  }
  if (!record.refreshToken || !record.clientId) {
    throw new MintError('LOGIN_REQUIRED', 'Missing refresh credentials. Please run login again for this account.');
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: record.refreshToken,
    client_id: record.clientId,
  });
  if (record.clientSecret) body.set('client_secret', record.clientSecret);

  let res;
  try {
    res = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
  } catch {
    throw new MintError('NETWORK_ERROR', 'Network error while refreshing OAuth token.', { retryable: true });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (data?.error === 'invalid_grant') {
      throw new MintError('LOGIN_REQUIRED', 'OAuth refresh failed (invalid_grant): run login again for this account');
    }
    throw new MintError('REFRESH_FAILED', 'OAuth token refresh failed. Check your OAuth client configuration.', {
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  const lifetime = Number(data?.expires_in ?? 3600);
  if (typeof data?.access_token !== 'string' || !data.access_token || !Number.isFinite(lifetime) || lifetime <= 0) {
    throw new MintError('REFRESH_FAILED', 'Invalid OAuth token response. Stored credentials were left unchanged.');
  }
  const updated = {
    ...record,
    accessToken: data.access_token,
    expiryDate: Date.now() + lifetime * 1000,
    scope: data.scope || record.scope,
    refreshToken: data.refresh_token || record.refreshToken,
  };
  saveToken(updated);
  return updated.accessToken;
}
