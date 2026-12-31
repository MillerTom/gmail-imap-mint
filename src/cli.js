#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listTokens } from './token.js';
import { invalid, MintError, publicError } from './errors.js';

const HELP = `gmail-imap-mint - Gmail in JSON for scripts, agents and screen readers

Usage:
  gmail-imap-mint <command> [options]
  gmail-imap-mint check --demo --preview
  gmail-imap-mint check --limit 5 --json
  gmail-imap-mint read --uid 123 --max-chars 2000

Commands:
  login      Sign in once with a Google Desktop OAuth client
  accounts   List local accounts and expiry times
  check      Show recent unread mail or new arrivals since a cursor
  search     Find messages in INBOX, newest first
  read       Read one message as plain text, without marking it read
  send       Send mail via SMTP (use --dry-run to preview)

General options:
  --json                   Compact JSON and structured errors on stderr
  --help, -h               Show this help
  --version, -v            Print the installed version

login options:
  --email <email>          Expected Google account (required)
  --credentials-file <path>   Downloaded OAuth client JSON
  --client-id <id>         Or set GOOGLE_CLIENT_ID
  --client-secret <value>  Prefer the file or GOOGLE_CLIENT_SECRET
  --no-open                Print the authorization URL without opening it

check, search and read options:
  --account <email>        Defaults to GMAIL_IMAP_MINT_ACCOUNT or the only account
  --demo                   Use a fictional offline inbox (check and read only)

check and search options:
  --limit <N>              1-100 results, default 10 (maximum 10 with --preview)
  --preview                Include up to 240 characters of each message

check options:
  --cursor <value>         New arrivals since a previous check, oldest first
                           Keep the returned cursor. Repeat while moreNew is true.

search options:
  --query <text>           Gmail search syntax, e.g. "has:attachment newer_than:7d"
  --from <text>            Match sender
  --subject <text>         Match subject
  --text <text>            Match headers or body
  --since <YYYY-MM-DD>     Received on or after this day
  --before <YYYY-MM-DD>    Received before this day
  --before-uid <N>         Page back from the previous result's lowest UID
  --thread-id <id>         Match a Gmail thread ID returned by check
  --unseen                 Only unread messages

read options:
  --uid <N>                Message UID from check or search (required)
  --uid-validity <N>       Reject stale UIDs after an inbox reset
  --max-chars <N>          1-50000 characters, default 50000

send options:
  --account <email>        Explicit sender (required)
  --to <emails>            Comma-separated recipients (required)
  --subject <text>         Subject line (required)
  --body <text>            Plain text body
  --body-file <path>       Read plain text from a file instead
  --reply-to <email>       Optional Reply-To address
  --dry-run                Print a summary without network access or sending
`;

const commands = {
  login: ['email', 'credentials-file', 'client-id', 'client-secret', 'no-open'],
  accounts: [],
  check: ['account', 'limit', 'cursor', 'preview', 'demo'],
  search: ['account', 'limit', 'query', 'from', 'subject', 'text', 'since', 'before', 'before-uid', 'thread-id', 'unseen', 'preview'],
  read: ['account', 'uid', 'uid-validity', 'max-chars', 'demo'],
  send: ['account', 'to', 'subject', 'body', 'body-file', 'reply-to', 'dry-run'],
};
const switches = new Set(['no-open', 'preview', 'demo', 'unseen', 'dry-run', 'json']);
const flags = Object.fromEntries([...Object.values(commands).flat(), 'json'].map((name) => [
  name, { type: switches.has(name) ? 'boolean' : 'string' },
]));
flags.help = { type: 'boolean', short: 'h' };
flags.version = { type: 'boolean', short: 'v' };

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: flags, allowPositionals: true, tokens: true });
  } catch (err) {
    // Node's default parse errors can echo the next argument, including secrets.
    const name = /^(?:Unknown option|Option) '--([a-z-]+)'/.exec(err.message)?.[1];
    if (name && Object.hasOwn(flags, name)) throw invalid(`Missing or invalid value for --${name}. See --help.`);
    throw invalid('Unknown or invalid option. See --help.');
  }
  const { positionals, values, tokens } = parsed;
  const [command] = positionals;
  if (values.help || command === 'help' || !argv.length) return { command: 'help' };
  if (values.version) return { command: 'version' };
  if (positionals.length !== 1 || !Object.hasOwn(commands, command)) {
    throw invalid('Expected one command. See --help for usage.');
  }
  const seen = new Set();
  for (const { kind, name, value } of tokens) {
    if (kind !== 'option') continue;
    if (seen.has(name)) throw invalid(`Duplicate option --${name}.`);
    if (name !== 'json' && !commands[command].includes(name)) throw invalid(`--${name} is not valid for ${command}.`);
    if (typeof value === 'string' && !value.trim() && name !== 'body') throw invalid(`Missing value for --${name}.`);
    seen.add(name);
  }
  if (values.demo && values.account) throw invalid('Use --demo without --account.');
  return { command, opts: values };
}

function readCredentials(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const block = raw.installed || raw.web || raw;
    if (!block.client_id || typeof block.client_id !== 'string') throw invalid('No client_id in credentials file.');
    return { clientId: block.client_id, clientSecret: block.client_secret };
  } catch {
    throw new MintError('CREDENTIALS_ERROR', 'Cannot read OAuth credentials. Use a Desktop client JSON file with client_id.');
  }
}

function required(opts, name) {
  if (!opts[name]) throw invalid(`Missing required option --${name}.`);
  return opts[name];
}

async function execute(command, opts) {
  if (command === 'accounts') return listTokens();
  if (command === 'login') {
    const expectedEmail = required(opts, 'email');
    const creds = opts['credentials-file'] ? readCredentials(opts['credentials-file']) : {};
    const clientId = creds.clientId || opts['client-id'] || process.env.GOOGLE_CLIENT_ID;
    const clientSecret = creds.clientSecret || opts['client-secret'] || process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId) throw invalid('Provide --credentials-file, --client-id or GOOGLE_CLIENT_ID.');
    const { login } = await import('./oauth.js');
    return login({ expectedEmail, clientId, clientSecret, openBrowser: !opts['no-open'] });
  }
  if (command === 'send') {
    const account = required(opts, 'account');
    const to = required(opts, 'to');
    const subject = required(opts, 'subject');
    if (opts['body-file'] && opts.body !== undefined) throw invalid('Choose --body or --body-file.');
    let text = opts.body ?? '';
    if (opts['body-file']) {
      try { text = fs.readFileSync(opts['body-file'], 'utf8'); }
      catch { throw new MintError('FILE_ERROR', 'Cannot read --body-file. Check the path and permissions.'); }
    }
    const { sendMail } = await import('./smtp.js');
    return sendMail({ account, to, subject, text, replyTo: opts['reply-to'], dryRun: opts['dry-run'] });
  }

  const inbox = opts.demo ? (await import('./demo.js')).demoInbox() : { account: opts.account };
  const { checkInbox, searchMail, readMessage } = await import('./imap.js');
  if (command === 'read') {
    return readMessage({ ...inbox, uid: required(opts, 'uid'), maxChars: opts['max-chars'], uidValidity: opts['uid-validity'] });
  }
  const common = { ...inbox, limit: opts.limit, preview: opts.preview };
  if (command === 'check') return checkInbox({ ...common, cursor: opts.cursor });
  return searchMail({
    ...common, from: opts.from, subject: opts.subject, text: opts.text, query: opts.query,
    since: opts.since, before: opts.before, unseen: opts.unseen, beforeUid: opts['before-uid'], threadId: opts['thread-id'],
  });
}

export async function main(argv = process.argv.slice(2)) {
  const { command, opts } = parse(argv);
  if (command === 'help') return process.stdout.write(HELP);
  if (command === 'version') {
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return process.stdout.write(`${version}\n`);
  }
  const result = await execute(command, opts);
  process.stdout.write(`${JSON.stringify(result, null, opts.json ? 0 : 2)}\n`);
}

// npm links the executable by symlink on Unix. Resolve both the link and URL
// escaping (including spaces) before comparing the entry point.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const { code, message, retryable } = publicError(err);
    const output = process.argv.slice(2).includes('--json')
      ? JSON.stringify({ error: { code, message, retryable } })
      : `Error: ${message}`;
    process.stderr.write(`${output}\n`);
    process.exitCode = 1;
  });
}
