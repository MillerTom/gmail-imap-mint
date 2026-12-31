import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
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
  const normalized = validateEmail(email);
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  return path.join(getAccountsDir(), `${hash}.json`);
}

function ensureAccountsDir() {
  const dir = getAccountsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

export function saveToken(record) {
  if (!record || !record.email) throw new Error('Token record requires an email');
  ensureAccountsDir();
  const filePath = tokenFilePath(record.email);
  const payload = { ...record, email: validateEmail(record.email), updatedAt: Date.now() };
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
  }
  return filePath;
}

export function loadToken(email) {
  const filePath = tokenFilePath(email);
  if (!fs.existsSync(filePath)) {
    throw new Error(`No stored token for ${validateEmail(email)}. Run login first.`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function listTokens() {
  const dir = getAccountsDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        return { email: rec.email, scope: rec.scope, expiryDate: rec.expiryDate, expiry: rec.expiryDate ? new Date(rec.expiryDate).toISOString() : null };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(a.email).localeCompare(String(b.email)));
}

export async function getAccessToken(email, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const tokenUrl = options.tokenUrl || process.env.GMAIL_IMAP_MINT_TOKEN_URL || DEFAULT_TOKEN_URL;
  const record = loadToken(email);
  if (record.expiryDate && record.expiryDate - 60000 > Date.now()) {
    return record.accessToken;
  }
  if (!record.refreshToken) {
    throw new Error(`No refresh token stored for ${record.email}; run login again for this account`);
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
    });
  } catch {
    throw new Error('Network error while refreshing OAuth token');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === 'invalid_grant') {
      throw new Error('OAuth refresh failed (invalid_grant): run login again for this account');
    }
    throw new Error(`OAuth token refresh failed: ${typeof data.error === 'string' ? data.error : `HTTP ${res.status}`}`);
  }
  const updated = {
    ...record,
    accessToken: data.access_token || record.accessToken,
    expiryDate: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : record.expiryDate,
    scope: data.scope || record.scope,
    refreshToken: data.refresh_token || record.refreshToken,
  };
  saveToken(updated);
  return updated.accessToken;
}
