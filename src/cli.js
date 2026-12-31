#!/usr/bin/env node
import fs from 'node:fs';
import { login } from './oauth.js';
import { listTokens } from './token.js';
import { searchMail, readMessage } from './imap.js';
import { sendMail } from './smtp.js';

const HELP = `gmail-imap-mint - OAuth2 IMAP/SMTP bridge for Gmail (clean JSON output)

Usage:
  gmail-imap-mint <command> [options]

Commands:
  login     Authorize a Gmail account and store tokens locally
  accounts  List locally stored account emails and token expiry timestamps
  search    Search inbox messages and print a JSON array
  read      Read one message as plain text and print a JSON object
  send      Send mail via SMTP and print a JSON result

login options:
  --email <email>                 Expected Google account email (required)
  --credentials-file <path>       OAuth JSON file (Google "installed"/"web" or gcloud ADC format)
  --client-id <id>                OAuth client ID (or env GOOGLE_CLIENT_ID)
  --client-secret <secret>        OAuth client secret (or env GOOGLE_CLIENT_SECRET; prefer --credentials-file)
  --no-open                       Do not open browser automatically; print URL only

search options:
  --account <email>               Stored Gmail account (required)
  --from <text>                   Match sender
  --subject <text>                Match subject
  --text <text>                   Match message text
  --since <YYYY-MM-DD>            Messages since date
  --unseen                        Only unread messages
  --limit <N>                     Max results 1-100 (default 10)

read options:
  --account <email>               Stored Gmail account (required)
  --uid <number>                  IMAP UID from search (required)

send options:
  --account <email>               Stored Gmail account (required)
  --to <emails>                   Recipient or comma-separated recipients
  --subject <text>                Subject line
  --body <text>                   Plain text body (or use --body-file)
  --body-file <path>              Read plain text body from file
  --reply-to <email>              Optional Reply-To address
  --dry-run                       Validate and print summary without network or sending
`;

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  const boolFlags = new Set(['unseen', 'no-open', 'dry-run', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') { opts.help = true; continue; }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (boolFlags.has(key)) opts[key] = true;
      else {
        if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
        opts[key] = argv[++i];
      }
    } else positional.push(arg);
  }
  return { command: positional[0], opts };
}

function readCredentialsFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const block = raw.installed || raw.web || raw;
  if (!block.client_id) throw new Error(`No client_id found in credentials file: ${file}`);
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

export async function main(argv = process.argv.slice(2)) {
  const { command, opts } = parseArgs(argv);
  if (opts.help || !command || command === 'help' || command === '--help') {
    process.stdout.write(HELP);
    return;
  }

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
    const result = await login({
      clientId,
      clientSecret,
      expectedEmail,
      openBrowser: !opts['no-open'],
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (command === 'accounts') {
    process.stdout.write(`${JSON.stringify(listTokens(), null, 2)}\n`);
  } else if (command === 'search') {
    const result = await searchMail({
      account: requireOpt(opts, 'account'),
      from: opts.from,
      subject: opts.subject,
      text: opts.text,
      since: opts.since,
      unseen: opts.unseen,
      limit: opts.limit ? Number.parseInt(opts.limit, 10) : 10,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (command === 'read') {
    const result = await readMessage({
      account: requireOpt(opts, 'account'),
      uid: requireOpt(opts, 'uid'),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (command === 'send') {
    const text = opts['body-file'] ? fs.readFileSync(opts['body-file'], 'utf8') : (opts.body ?? '');
    const result = await sendMail({
      account: requireOpt(opts, 'account'),
      to: requireOpt(opts, 'to'),
      subject: requireOpt(opts, 'subject'),
      text,
      replyTo: opts['reply-to'],
      dryRun: Boolean(opts['dry-run']),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`Error: ${sanitizeMessage(err?.message || err)}\n`);
    process.exitCode = 1;
  });
}
