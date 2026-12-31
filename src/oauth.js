import http from 'node:http';
import { randomBytes } from 'node:crypto';
import open from 'open';
import { googleClient, MAIL_SCOPE, saveToken, tokenFields, validateEmail } from './token.js';

const scopes = [MAIL_SCOPE, 'openid', 'email'];

function reply(res, status, message) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  });
  res.end(message);
}

async function exchangeCode(client, grant, expectedEmail) {
  let tokens;
  try {
    ({ tokens } = await client.getToken(grant));
  } catch (err) {
    if (!err.response) throw new Error('Network error contacting Google token endpoint.');
    throw new Error('Token exchange failed. Check your Desktop app credentials.');
  }
  const access = tokenFields(tokens);
  client.setCredentials({ access_token: access.accessToken });
  let user;
  try {
    ({ data: user } = await client.request({ url: 'https://openidconnect.googleapis.com/v1/userinfo' }));
  } catch (err) {
    if (!err.response) throw new Error('Network error fetching Google userinfo.');
    throw new Error('Could not read verified email from Google userinfo.');
  }
  if (!user?.email) throw new Error('Could not read verified email from Google userinfo.');
  if (user.email_verified !== true) throw new Error('Google account email is not verified.');
  const email = validateEmail(user.email);
  if (email !== expectedEmail) throw new Error('Logged-in account does not match expected email. Choose the correct account and retry.');
  return { email, ...access };
}

export async function login({
  clientId,
  clientSecret,
  expectedEmail,
  openBrowser = true,
  timeoutMs = 600000,
  onUrl = (url) => process.stderr.write(`Open this URL to authorize:\n${url}\n`),
}) {
  if (!clientId) throw new Error('clientId is required');
  expectedEmail = validateEmail(expectedEmail);
  const controller = new AbortController();
  const { signal } = controller;
  const client = await googleClient({ clientId, clientSecret }, signal);
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  const state = randomBytes(24).toString('base64url');

  return new Promise((resolve, reject) => {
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

    const server = http.createServer(async (req, res) => {
      try {
        const request = new URL(req.url, 'http://127.0.0.1');
        if (req.method !== 'GET' || request.pathname !== '/callback') return reply(res, 404, 'Unknown path.');
        if (exchanging || signal.aborted) return reply(res, 409, 'Login is already in progress.');
        const q = request.searchParams;
        if (q.get('state') !== state) throw new Error('OAuth state mismatch. Please retry login.');
        if (q.has('error')) {
          throw new Error(q.get('error') === 'access_denied' ? 'Google authorization failed (access_denied).' : 'Google authorization failed.');
        }
        const code = q.get('code');
        if (!code) throw new Error('Missing authorization code in callback.');
        exchanging = true;
        const record = await exchangeCode(client, { code, codeVerifier, redirect_uri: redirectUri }, expectedEmail);
        if (signal.aborted) return;
        const storedAt = saveToken({ ...record, clientId, clientSecret });
        reply(res, 200, 'Login complete. You can close this tab and return to the terminal.');
        finish(null, { email: record.email, scope: record.scope, expiryDate: record.expiryDate, storedAt });
      } catch (err) {
        reply(res, exchanging ? 500 : 400, 'Login failed. Return to the terminal for details.');
        finish(err);
      }
    });

    server.on('error', () => finish(new Error('Cannot start the local login callback. Allow loopback connections and retry.')));
    const timer = setTimeout(() => {
      finish(new Error('OAuth login timed out. Run login again.'));
      server.closeAllConnections();
    }, timeoutMs);
    server.listen(0, '127.0.0.1', () => {
      try {
        redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
        const url = client.generateAuthUrl({
          redirect_uri: redirectUri, scope: scopes, state,
          code_challenge: codeChallenge, code_challenge_method: 'S256',
          access_type: 'offline', prompt: 'consent', include_granted_scopes: true,
        });
        onUrl(url);
        if (openBrowser) open(url).catch(() => {}); // The URL is also printed for manual login.
      } catch {
        finish(new Error('Cannot start browser authorization. Check the OAuth configuration or try --no-open.'));
      }
    });
  });
}
