# Contributing to gmail-imap-mint

```sh
git clone https://github.com/MillerTom/gmail-imap-mint.git
cd gmail-imap-mint
npm ci --ignore-scripts
npm test
```

Use Node 20 or newer. Node 24 is used for coverage and packaging.

## Tests

- `npm test` runs the offline `node:test` suite. Use temporary account stores, native Node mocks, fixture mail and Nodemailer's stream transport. Never send real emails in tests.
- `GIM_TEST_LOOPBACK=1 npm test` also exercises OAuth callbacks on a random localhost port. All Google endpoints remain stubbed.
- `npm run test:coverage` checks at least 90% line coverage, 80% branch coverage and 90% function coverage across `src/` on Node 24.
- `npm run test:live` is a separate, opt-in Gmail integration test. Run it on a trusted machine with signed-in accounts you are authorized to test. It checks local token permissions and account output, refreshes credentials as needed, searches each inbox, and reads one message from each nonempty inbox. It checks the IMAP seen flag before and after. Concurrent inbox activity can affect the result. Use `GMAIL_IMAP_MINT_HOME` to select a separate set of test accounts.

Never place Gmail credentials or mail data in GitHub Actions, commits, issues or logs. Use fictional addresses under `example.com` in fixtures and docs. Keep help and errors plain and linear for screen readers. Preserve JSON stdout and document any changes to command behavior.

For larger changes, coordinate in a [GitHub issue](https://github.com/MillerTom/gmail-imap-mint/issues) first. Keep pull requests focused. Include regression tests and describe how you verified the change.

## CI and releases

[CI](.github/workflows/ci.yml) runs Node 20, 22, 24 and 26 on Linux and Node 24 on macOS and Windows. A separate job packs the project with npm and installs the actual archive in a temporary path before testing its executable. No Gmail sign-in is required.

To prepare a release, update `package.json` and `package-lock.json` together, for example with `npm version minor --no-git-tag-version`. Review the changes, merge them into `main` and verify CI. Inspect `npm pack --dry-run` before publishing.

From the intended commit on `main`, push only the stable version tag when you are ready for a public release.

```sh
tag="v$(node -p 'require("./package.json").version')"
git tag -a "$tag" -m "$tag"
git push origin "refs/tags/$tag"
```

The tag must match `vMAJOR.MINOR.PATCH`, the package version and a commit on `main`. After all tests pass, the release job downloads the tested archive, verifies its SHA-256 checksum and publishes both files to GitHub Releases. The workflow does not publish to the npm registry.
