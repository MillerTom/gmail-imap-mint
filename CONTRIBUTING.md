# Contributing to gmail-imap-mint

Thanks for helping build reliable, accessible mail access for AI agents and screen-reader users!

## Dev setup

```sh
git clone https://github.com/MillerTom/gmail-imap-mint.git
cd gmail-imap-mint
npm ci
npm test
```

Requires Node.js >= 20 (CI and maintainers run Node 24).

## Ground rules

- **Offline tests only.** All unit tests must run with `node:test` and mocked `fetchImpl` / transport stubs or temp directories. Never call live Google OAuth, IMAP, or SMTP endpoints in tests, and never send real emails from tests.
- **Secret hygiene.** Never commit `.env`, credentials JSON, OAuth tokens, refresh tokens, client secrets, or real personal email addresses. Use fictional addresses like `alice@example.com` and `bob@gmail.com` in fixtures and docs. Tokens written by the tool belong outside the repo under `0700`/`0600` permissions.
- **Accessibility first.** Keep stdout machine-readable JSON and `--help`/error output plain and linear — no ANSI cursor tricks, spinners, or screen-reader-unfriendly output.
- **PR conventions.** Keep pull requests focused and small. Describe what changed and how you verified it. Add or update `node:test` coverage for behavior changes. Run `npm test` before submitting. Comment on an issue to claim it before starting large work.

## Good places to start

See the `good first issue` and `help wanted` labels on [GitHub Issues](https://github.com/MillerTom/gmail-imap-mint/issues).
