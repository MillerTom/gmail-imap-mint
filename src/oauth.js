import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { saveToken, validateEmail, DEFAULT_TOKEN_URL } from './token.js';
import { invalid, MintError, publicError } from './errors.js';

export const DEFAULT_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const DEFAULT_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
export const DEFAULT_SCOPES = ['https://mail.google.com/', 'openid', 'email'];

export function createPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function createAuthorizationRequest({ clientId, redirectUri, scopes, state, codeChallenge, authUrl = DEFAULT_AUTH_URL }) {
  const url = new URL(authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', (Array.isArray(scopes) ? scopes : [scopes]).join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  return url.toString();
}

function reply(res, status, message) {
  const title = status === 200 ? 'Login complete' : 'Login failed';
  const text = message.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'",
    connection: 'close',
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${text}</p></body></html>`);
}

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // The URL is also printed for manual login.
  child.unref();
}

function loginError(message) {
  return new MintError('LOGIN_FAILED', message);
}

async function exchangeCode({ code, redirectUri, verifier, clientId, clientSecret, expectedEmail, scopes, tokenUrl, userinfoUrl, fetchImpl, signal }) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  if (clientSecret) form.set('client_secret', clientSecret);

  let response;
  try {
    response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'error',
      signal,
    });
  } catch {
    throw new MintError('NETWORK_ERROR', 'Network error contacting Google token endpoint.', { retryable: true });
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.access_token) throw loginError('Token exchange failed. Check your Desktop app credentials.');
  if (!data.refresh_token) throw loginError('Google did not return a refresh token. Revoke prior access or retry login.');
  const scope = data.scope ?? scopes.join(' ');
  if (typeof scope !== 'string' || !scope.split(/\s+/).includes('https://mail.google.com/')) {
    throw loginError('Google did not grant Gmail IMAP access. Run login again and review the requested permissions.');
  }

  try {
    response = await fetchImpl(userinfoUrl, {
      headers: { authorization: `Bearer ${data.access_token}` },
      redirect: 'error',
      signal,
    });
  } catch {
    throw new MintError('NETWORK_ERROR', 'Network error fetching Google userinfo.', { retryable: true });
  }
  const user = await response.json().catch(() => null);
  if (!response.ok || !user?.email) throw loginError('Could not read verified email from Google userinfo.');
  if (user.email_verified !== true) throw loginError('Google account email is not verified.');
  const email = validateEmail(user.email);
  if (expectedEmail && email !== expectedEmail) throw loginError('Logged-in account does not match expected email. Choose the correct account and retry.');
  return {
    email, clientId, clientSecret: clientSecret || undefined,
    refreshToken: data.refresh_token, accessToken: data.access_token,
    expiryDate: Date.now() + Number(data.expires_in || 3600) * 1000,
    scope,
  };
}

export async function login({
  clientId,
  clientSecret,
  expectedEmail,
  openBrowser: shouldOpen = true,
  timeoutMs = 600000,
  fetchImpl = globalThis.fetch,
  createServer = http.createServer,
  tokenUrl = process.env.GMAIL_IMAP_MINT_TOKEN_URL || DEFAULT_TOKEN_URL,
  userinfoUrl = process.env.GMAIL_IMAP_MINT_USERINFO_URL || DEFAULT_USERINFO_URL,
  authUrl = process.env.GMAIL_IMAP_MINT_AUTH_URL || DEFAULT_AUTH_URL,
  scopes = DEFAULT_SCOPES,
  onUrl = (url) => process.stderr.write(`Open this URL to authorize:\n${url}\n`),
}) {
  if (!clientId) throw invalid('clientId is required');
  if (expectedEmail !== undefined) expectedEmail = validateEmail(expectedEmail);
  const state = crypto.randomBytes(24).toString('base64url');
  const { verifier, challenge } = createPkce();

  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const { signal } = controller;
    let redirectUri;
    let exchanging = false;
    const finish = (err, result) => {
      if (signal.aborted) return;
      controller.abort();
      clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else resolve(result);
    };

    const server = createServer(async (req, res) => {
      try {
        const request = new URL(req.url, 'http://127.0.0.1');
        if (req.method !== 'GET' || request.pathname !== '/callback') return reply(res, 404, 'Unknown path.');
        if (exchanging || signal.aborted) return reply(res, 409, 'Login is already in progress.');
        const q = request.searchParams;
        if (q.get('state') !== state) throw loginError('OAuth state mismatch. Please retry login.');
        if (q.has('error')) {
          throw loginError(q.get('error') === 'access_denied' ? 'Google authorization failed (access_denied).' : 'Google authorization failed.');
        }
        const code = q.get('code');
        if (!code) throw loginError('Missing authorization code in callback.');
        exchanging = true;
        const record = await exchangeCode({
          code, redirectUri, verifier, clientId, clientSecret, expectedEmail, scopes,
          tokenUrl, userinfoUrl, fetchImpl, signal,
        });
        if (signal.aborted) return;
        const storedAt = saveToken(record);
        reply(res, 200, `Signed in as ${record.email}. You can close this tab and return to the terminal.`);
        finish(null, { email: record.email, scope: record.scope, expiryDate: record.expiryDate, storedAt });
      } catch (err) {
        const safe = publicError(err);
        reply(res, exchanging ? 500 : 400, safe.message);
        finish(safe);
      }
    });

    server.on('error', () => finish(loginError('Cannot start the local login callback. Allow loopback connections and retry.')));
    const timer = setTimeout(() => {
      finish(loginError('OAuth login timed out. Run login again.'));
      server.closeAllConnections?.();
    }, timeoutMs);
    server.listen(0, '127.0.0.1', () => {
      try {
        redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
        const url = createAuthorizationRequest({ clientId, redirectUri, scopes, state, codeChallenge: challenge, authUrl });
        onUrl(url);
        if (shouldOpen) openInBrowser(url);
      } catch {
        finish(loginError('Cannot start browser authorization. Check the OAuth configuration or try --no-open.'));
      }
    });
  });
}
