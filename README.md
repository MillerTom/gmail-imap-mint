# gmail-imap-mint

An OAuth2-to-IMAP/SMTP bridge for Gmail that mints and stores tokens locally, then gives AI agents and screen-reader users clean, machine-readable JSON mail commands.

## What & why

Gmail's webmail DOM changes constantly, is heavy with JavaScript, and is painful or brittle to scrape — both for automation agents and for people using screen readers. Gmail's IMAP and SMTP protocols are stable, fast, and structured.

`gmail-imap-mint` logs in with OAuth2 (loopback Authorization Code flow with PKCE S256 and `state` CSRF protection), stores tokens locally with strict file permissions, and exposes simple CLI commands for searching, reading, and sending mail. It never scrapes HTML webmail.

## Requirements

- Node.js >= 20 (tested on Node 24)
- A Google Cloud OAuth **Desktop app** client
- Gmail IMAP enabled for the account (Gmail Settings -> Forwarding and POP/IMAP -> IMAP access enabled — on by default for most Gmail accounts)

## Install

```sh
git clone https://github.com/MillerTom/gmail-imap-mint.git
cd gmail-imap-mint
npm install
npm link   # optional: installs the `gmail-imap-mint` bin globally
```

Or run directly without linking:

```sh
node /path/to/gmail-imap-mint/src/cli.js --help
```

## Security & privacy design

- **Full Gmail scope for XOAUTH2:** Google requires the scope `https://mail.google.com/` for both IMAP and SMTP XOAUTH2 (narrower scopes fail XOAUTH2 authentication). We request `https://mail.google.com/ openid email` with `access_type=offline` and `prompt=consent` so a refresh token is always issued.
- **Local token storage outside the repo:** Tokens live in `~/.config/gmail-imap-mint/accounts/` by default. Set `GMAIL_IMAP_MINT_HOME` to override the parent directory; tokens are stored in `<GMAIL_IMAP_MINT_HOME>/accounts/<sha256-of-lowercase-email>.json`.
  - Directory mode: `0700`
  - Token JSON file mode: `0600`
  - Atomic writes: write a `0600` temp file, then `rename`
- **No secret logging:** Tokens, client secrets, and `Authorization` headers are never printed. CLI errors are sanitized and exit with code `1`.
- **PKCE + state:** Public loopback clients authenticate the token exchange with a PKCE S256 `code_verifier` and validate `state` on the callback.

## Google Cloud OAuth Desktop App setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable the **Gmail API** under APIs & Services. (Note: IMAP/SMTP XOAUTH2 with the `https://mail.google.com/` scope authenticates via Gmail IMAP access itself — make sure IMAP is enabled in Gmail Settings -> Forwarding and POP/IMAP.)
3. Configure the **OAuth consent screen**: choose **External**. While the app is in **Testing** status, add your Gmail address as a **Test user**.
4. Go to **APIs & Services -> Credentials -> Create Credentials -> OAuth client ID**.
5. Set **Application type** to **Desktop app** and give it a name.
6. Download the JSON file (it looks like `{"installed":{"client_id":"...","client_secret":"..."}}`) or note the `client_id` and `client_secret`.
   - Desktop loopback clients also work without a client secret (public PKCE client), but `--credentials-file` handles both downloaded Google JSON and flat gcloud ADC-style `{"client_id":...,"client_secret":...}` JSON.

## CLI usage

Prefer `--credentials-file` or environment variables over passing `--client-secret` on argv — command-line arguments can appear in shell history and process listings.

### Login

```sh
gmail-imap-mint login --email alice@example.com --credentials-file /path/to/client_secret.json

# Or with environment variables:
export GOOGLE_CLIENT_ID="your-client-id"
export GOOGLE_CLIENT_SECRET="your-client-secret"
gmail-imap-mint login --email alice@example.com

# Print the URL without launching a browser (useful over SSH or with assistive tech):
gmail-imap-mint login --email alice@example.com --credentials-file creds.json --no-open
```

`login` binds `http://127.0.0.1:<random-port>/callback`, opens your browser, exchanges the code with PKCE, verifies the returned `userinfo` email (and `email_verified`), and prints a non-secret summary `{ email, scope, expiryDate, storedAt }`.

### List accounts

```sh
gmail-imap-mint accounts
# [{"email":"alice@example.com","scope":"...","expiryDate":1730000000000,"expiry":"..."}]
```

### Search mail

```sh
gmail-imap-mint search --account alice@example.com --from bob@gmail.com --unseen --limit 5
gmail-imap-mint search --account alice@example.com --subject "invoice" --since 2026-01-01
```

Returns a JSON array of `{ uid, from, subject, date }` (newest first, limit capped 1..100).

### Read a message

```sh
gmail-imap-mint read --account alice@example.com --uid 12345
```

Returns `{ uid, subject, from, to, date, text, truncated }` (plain text up to 50,000 characters; attachment contents are never returned).

### Send mail

Always preview with `--dry-run` first (zero network connections):

```sh
gmail-imap-mint send --account alice@example.com --to bob@gmail.com --subject "Hi" --body "Hello Bob" --dry-run
```

Then send for real:

```sh
gmail-imap-mint send --account alice@example.com --to bob@gmail.com,cc@example.com --subject "Hi" --body "Hello" --reply-to alice@example.com
gmail-imap-mint send --account alice@example.com --to bob@gmail.com --subject "Report" --body-file ./report.txt
```

## Accessibility

- Plain, linear `--help` text with no ANSI escape sequences, spinners, or TUI widgets.
- Structured JSON on stdout and concise human-readable error messages on stderr (exit code `1`), so screen readers and scripts both get predictable output.
- `--no-open` prints a copy-pasteable authorization URL cleanly.

## Troubleshooting

- **`invalid_grant` / "run login again for this account":** Refresh tokens expire or get revoked (for example after 7 days while the OAuth consent screen is in Testing status, or if you revoke access). Run `login` again for that account.
- **Google "unverified app" warning:** Expected for a personal OAuth app in Testing mode. Click **Advanced -> Go to <app name> (unsafe)** and continue with your own account.
- **IMAP disabled:** Enable IMAP in Gmail under Settings -> Forwarding and POP/IMAP.
- **Loopback redirect issues:** Do not register a fixed redirect URI manually — Google Desktop app clients allow dynamic `http://127.0.0.1:<port>/callback` loopback redirects automatically. Ensure no firewall blocks localhost loopback connections.
- **Wrong account signed in:** Pass `--email` matching the intended account; `login` rejects mismatched or unverified emails.

## Call for Contributors

We'd love your help making `gmail-imap-mint` better for AI agents and screen-reader users alike!

Concrete ways to contribute:

- OS keychain token storage (macOS Keychain / libsecret)
- A screen-reader and Braille-friendly interactive login wizard
- Provider presets (Outlook, Fastmail, iCloud)
- Documentation, accessibility audits, and offline test coverage

Browse [GitHub Issues](https://github.com/MillerTom/gmail-imap-mint/issues) (look for `good first issue` and `help wanted`), or start with our [Call for contributors umbrella issue](https://github.com/MillerTom/gmail-imap-mint/issues). Comment on an issue to claim it, and see [CONTRIBUTING.md](CONTRIBUTING.md) — offline tests and zero secrets in commits are our two golden rules.

## License

MIT — Copyright (c) 2026 Thomas Miller
