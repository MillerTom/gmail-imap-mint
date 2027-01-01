#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getAccessToken, listTokens } from './token.js';

const HELP = `gmail-imap-mint - OAuth2 IMAP/SMTP bridge for Gmail (clean JSON output)

Usage:
  gmail-imap-mint <command> [options]

Commands:
  login     Authorize a Gmail account and store tokens locally
  accounts  List locally stored account emails and token expiry timestamps
  token     Print a fresh OAuth access token for one account (for XOAUTH2 clients)
  search    (deprecated: use himalaya for IMAP/SMTP) Search inbox messages and print a JSON array
  read      (deprecated: use himalaya for IMAP/SMTP) Read one message as plain text and print a JSON object
  send      (deprecated: use himalaya for IMAP/SMTP) Send mail via SMTP and print a JSON result

login options:
  --email <email>                 Expected Google account email (required)
  --credentials-file <path>       OAuth JSON file (Google "installed"/"web" or gcloud ADC format)
  --client-id <id>                OAuth client ID (or env GOOGLE_CLIENT_ID)
  --client-secret <secret>        OAuth client secret (or env GOOGLE_CLIENT_SECRET; prefer --credentials-file)
  --no-open                       Do not open browser automatically; print URL only

token options:
  --account <email>               Stored Gmail account (required)

search options:
  --account <email>               Defaults to GMAIL_IMAP_MINT_ACCOUNT or the only account
  --query <text>                  Gmail search syntax within INBOX
  --from <text>                   Match sender
  --subject <text>                Match subject
  --text <text>                   Match message text
  --since <YYYY-MM-DD>            Messages since date
  --unseen                        Only unread messages
  --limit <N>                     Max results 1-100 (default 10)

read options:
  --account <email>               Defaults to GMAIL_IMAP_MINT_ACCOUNT or the only account
  --uid <number>                  IMAP UID from search (required)
  --max-chars <N>                 Text limit 1-50000 (default 50000)

send options:
  --account <email>               Stored Gmail account (required)
  --to <emails>                   Recipient or comma-separated recipients
  --subject <text>                Subject line
  --body <text>                   Plain text body (or use --body-file)
  --body-file <path>              Read plain text body from file
  --reply-to <email>              Optional Reply-To address
  --dry-run                       Validate and print summary without network or sending
`;

const string = { type: 'string' };
const flag = { type: 'boolean' };
const options = {
  login: { email: string, 'credentials-file': string, 'client-id': string, 'client-secret': string, 'no-open': flag },
  accounts: {},
  token: { account: string },
  search: { account: string, from: string, subject: string, text: string, since: string, query: string, unseen: flag, limit: string },
  read: { account: string, uid: string, 'max-chars': string },
  send: { account: string, to: string, subject: string, body: string, 'body-file': string, 'reply-to': string, 'dry-run': flag },
};

function readCredentialsFile(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Cannot read the OAuth credentials JSON file.'); }
  const block = raw?.installed || raw?.web || raw;
  if (!block?.client_id) throw new Error('No client_id found in credentials file.');
  return { clientId: block.client_id, clientSecret: block.client_secret };
}

function requireOpt(opts, name) {
  if (!opts[name]) throw new Error(`Missing required option --${name}`);
  return opts[name];
}

export function sanitizeMessage(message) {
  return String(message)
    .replace(/(Bearer\s+)\S+/gi, '$1[redacted]')
    .replace(/((?:access|refresh)_token|client_secret)(["'\s:=]+)[^\s,"'}]+/gi, '$1$2[redacted]');
}

const deprecationWarnings = {
  search: 'WARNING: built-in search command is deprecated; use himalaya envelope search for IMAP. Token commands (login/accounts/token) remain supported.',
  read: 'WARNING: built-in read command is deprecated; use himalaya message read for IMAP. Token commands (login/accounts/token) remain supported.',
  send: 'WARNING: built-in send command is deprecated; use himalaya message send or msmtp for SMTP. Token commands (login/accounts/token) remain supported.',
};

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === 'help' || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }

  if (!Object.hasOwn(options, command)) throw new Error('Unknown command. See --help.');
  let parsed;
  try {
    parsed = parseArgs({ args, options: options[command], tokens: true });
  } catch {
    throw new Error('Invalid option or missing value. See --help.');
  }
  const opts = parsed.values;
  if (parsed.tokens.length !== Object.keys(opts).length) throw new Error('Provide each option only once.');
  for (const [key, value] of Object.entries(opts)) {
    if (typeof value === 'string' && key !== 'body' && !value.trim()) throw new Error(`Missing value for --${key}`);
  }

  if (Object.hasOwn(deprecationWarnings, command)) {
    process.stderr.write(`${deprecationWarnings[command]}\n`);
  }
  const result = await run(command, opts);
  if (command === 'token') process.stdout.write(`${result}\n`);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function run(command, opts) {
  if (command === 'accounts') return listTokens();
  if (command === 'token') return getAccessToken(requireOpt(opts, 'account'));
  if (command === 'login') {
    const expectedEmail = requireOpt(opts, 'email');
    let clientId = opts['client-id'] || process.env.GOOGLE_CLIENT_ID;
    let clientSecret = opts['client-secret'] || process.env.GOOGLE_CLIENT_SECRET;
    if (opts['credentials-file']) {
      const creds = readCredentialsFile(opts['credentials-file']);
      clientId = creds.clientId;
      clientSecret = creds.clientSecret || clientSecret;
    }
    if (!clientId) throw new Error('Provide --credentials-file or --client-id (or GOOGLE_CLIENT_ID)');
    const { login } = await import('./oauth.js');
    return login({
      clientId,
      clientSecret,
      expectedEmail,
      openBrowser: !opts['no-open'],
    });
  }
  if (command === 'search' || command === 'read') {
    const { searchMail, readMessage } = await import('./imap.js');
    if (command === 'search') return searchMail(opts);
    return readMessage({
      account: opts.account,
      uid: requireOpt(opts, 'uid'),
      maxChars: opts['max-chars'],
    });
  }
  if (command === 'send') {
    const { sendMail } = await import('./smtp.js');
    if (opts['body-file'] && opts.body !== undefined) throw new Error('Choose --body or --body-file.');
    const text = opts['body-file'] ? fs.readFileSync(opts['body-file'], 'utf8') : (opts.body ?? '');
    return sendMail({
      account: requireOpt(opts, 'account'),
      to: requireOpt(opts, 'to'),
      subject: requireOpt(opts, 'subject'),
      text,
      replyTo: opts['reply-to'],
      dryRun: Boolean(opts['dry-run']),
    });
  }
}

// Resolve npm's bin symlink and URL-escaped characters in installation paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`Error: ${sanitizeMessage(err?.message || err)}\n`);
    process.exitCode = 1;
  });
}
