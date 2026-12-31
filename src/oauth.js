import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { saveToken, validateEmail, DEFAULT_TOKEN_URL } from './token.js';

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

function htmlPage(title, message) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1><p>${esc(message)}</p></body></html>`;
}

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // URL is printed regardless
  }
}

export async function login({
  clientId,
  clientSecret,
  expectedEmail,
  openBrowser: shouldOpen = true,
  timeoutMs = 600000,
  fetchImpl = globalThis.fetch,
  tokenUrl = process.env.GMAIL_IMAP_MINT_TOKEN_URL || DEFAULT_TOKEN_URL,
  userinfoUrl = process.env.GMAIL_IMAP_MINT_USERINFO_URL || DEFAULT_USERINFO_URL,
  authUrl = process.env.GMAIL_IMAP_MINT_AUTH_URL || DEFAULT_AUTH_URL,
  scopes = DEFAULT_SCOPES,
  onUrl = (url) => process.stderr.write(`Open this URL to authorize:\n${url}\n`),
}) {
  if (!clientId) throw new Error('clientId is required');
  const state = crypto.randomBytes(24).toString('base64url');
  const { verifier, challenge } = createPkce();

  return await new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close(() => (err ? reject(err) : resolve(result)));
      server.closeAllConnections?.();
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          res.end(htmlPage('Not found', 'Unknown path.'));
          return;
        }
        const q = reqUrl.searchParams;
        if (q.get('state') !== state) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          res.end(htmlPage('Login failed', 'State mismatch. Please retry login.'));
          finish(new Error('OAuth state mismatch; possible CSRF or stale callback'));
          return;
        }
        if (q.get('error')) {
          const errCode = q.get('error');
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          res.end(htmlPage('Login failed', `Authorization error: ${errCode}. You can close this tab.`));
          finish(new Error(`Google authorization failed: ${errCode}`));
          return;
        }
        const code = q.get('code');
        if (!code) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          res.end(htmlPage('Login failed', 'Missing authorization code.'));
          finish(new Error('Missing authorization code in callback'));
          return;
        }

        const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        if (clientSecret) form.set('client_secret', clientSecret);

        let tokenRes;
        try {
          tokenRes = await fetchImpl(tokenUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: form.toString(),
          });
        } catch {
          throw new Error('Network error contacting Google token endpoint');
        }
        const tokenData = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenData.access_token) {
          throw new Error(`Token exchange failed: ${typeof tokenData.error === 'string' ? tokenData.error : `HTTP ${tokenRes.status}`}`);
        }

        let uiRes;
        try {
          uiRes = await fetchImpl(userinfoUrl, {
            headers: { authorization: `Bearer ${tokenData.access_token}` },
          });
        } catch {
          throw new Error('Network error fetching Google userinfo');
        }
        const userinfo = await uiRes.json().catch(() => ({}));
        if (!uiRes.ok || !userinfo.email) throw new Error('Could not read verified email from Google userinfo');
        if (userinfo.email_verified !== true) throw new Error('Google account email is not verified');
        const email = validateEmail(userinfo.email);
        if (expectedEmail && email !== validateEmail(expectedEmail)) {
          throw new Error(`Logged-in account ${email} does not match expected email ${validateEmail(expectedEmail)}`);
        }
        if (!tokenData.refresh_token) {
          throw new Error('Google did not return a refresh token; revoke prior access or retry with prompt=consent');
        }

        const expiryDate = Date.now() + Number(tokenData.expires_in || 3600) * 1000;
        const record = {
          email,
          clientId,
          clientSecret: clientSecret || undefined,
          refreshToken: tokenData.refresh_token,
          accessToken: tokenData.access_token,
          expiryDate,
          scope: tokenData.scope || scopes.join(' '),
        };
        const storedAt = saveToken(record);

        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(htmlPage('Login complete', `Signed in as ${email}. You can close this tab and return to the terminal.`));
        finish(null, { email, scope: record.scope, expiryDate, storedAt });
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
        res.end(htmlPage('Login failed', err.message));
        finish(err);
      }
    });

    server.on('error', (err) => finish(err));
    timer = setTimeout(() => finish(new Error(`OAuth login timed out after ${timeoutMs} ms`)), timeoutMs);
    server.listen(0, '127.0.0.1', () => {
      const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
      const url = createAuthorizationRequest({ clientId, redirectUri, scopes, state, codeChallenge: challenge, authUrl });
      onUrl(url);
      if (shouldOpen) openInBrowser(url);
    });
  });
}
