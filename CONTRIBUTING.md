# Contributing to gmail-imap-mint

```sh
git clone https://github.com/MillerTom/gmail-imap-mint.git
cd gmail-imap-mint
npm ci --engine-strict --ignore-scripts
npm run lint
npm test
```

Use Node 22 or newer. Node 24 is used for coverage and packaging.

## Tests

- `npm run lint` applies Biome's recommended rules to the source and tests. CI treats warnings as errors.
- `npm test` runs the offline `node:test` suite. It uses temporary account stores, Node mocks, fixture mail and Nodemailer's stream transport. OAuth tests use a random loopback port and stub HTTP requests to Google. Never send real emails in tests.
- `npm run test:coverage` checks at least 90% line coverage, 80% branch coverage and 90% function coverage across `src/` on Node 24.
- `npm run test:live` is a separate, opt-in Gmail integration test. Run it on a trusted machine with signed-in accounts you are authorized to test. It checks local token permissions and account output, refreshes credentials as needed, searches each inbox and reads one message from each nonempty inbox. It checks the IMAP seen flag before and after and verifies SMTP login without sending. Concurrent inbox activity can affect the result. Use `GMAIL_IMAP_MINT_HOME` to select a separate set of test accounts.

Never place Gmail credentials or mail data in GitHub Actions, commits, issues or logs. Use fictional addresses under `example.com` in fixtures and docs. Keep help and errors plain and linear for screen readers. Preserve JSON stdout and document any changes to command behavior.

For larger changes, coordinate in a [GitHub issue](https://github.com/MillerTom/gmail-imap-mint/issues) first. Keep pull requests focused. Include regression tests and describe how you verified the change.

## CI and releases

**Ready pull requests to `main` merge automatically after CI passes.** Keep work in draft while it needs review. Marking a draft ready, pushing a change or reopening the PR starts CI again. Maintainers must approve workflow runs from outside contributors' forks. Review the diff before approving a run, including any changes to workflows and tests. A passing PR can merge without a second confirmation.

[CI](.github/workflows/ci.yml) runs Node 22, 24 and 26 on Linux x64, plus Node 24 on Linux ARM64, macOS 26 Intel and Windows x64. The Linux x64 job on Node 24 runs lint, coverage, npm signature verification and a dependency audit that includes development tools. GitHub reviews dependency changes and runs CodeQL on JavaScript and GitHub Actions.

The package job installs the actual npm archive into an empty prefix, checks the CLI's exit status and output, then runs the offline suite inside the installed package. This tests what ships with the dependency versions a fresh installation resolves. CI uses no Gmail credentials.

Use GitHub-owned actions pinned to full commit SHAs. Dependabot proposes updates to those pins.

Version tags also require the full Node 24 suite on Apple Silicon. To rehearse that check before tagging, select **Include the Apple Silicon release test** when running CI from the Actions tab. If GitHub reports that a hosted runner never acquired a job, use **Re-run failed jobs** on that run.

The [merge workflow](.github/workflows/auto-merge.yml) runs from the default branch after successful PR CI. It matches the source repository, branch and commit, then requests a squash merge only if every required check succeeded in that CI run. This prevents an earlier draft run from qualifying a ready PR at the same commit. The workflow never checks out the PR or reads its artifacts.

The [main ruleset](https://github.com/MillerTom/gmail-imap-mint/rules/30975219) requires an up-to-date branch. Resolve conflicts and update stale branches with `gh pr update-branch <number>` when possible. Keep required checks in the CI workflow and their names in sync with the ruleset.

GitHub suppresses the push event for merges performed with `GITHUB_TOKEN`. After a successful bot merge, a separate job dispatches CI on `main`. The merge workflow ignores these runs. Maintainers can also run CI on `main` from the Actions tab to build and verify a candidate without creating a release.

To prepare a release, update `package.json` and `package-lock.json` together, for example with `npm version minor --no-git-tag-version`. Review the changes before marking the PR ready and verify CI. Inspect `npm pack --dry-run` before publishing.

Verify the commit and package version before pushing. The [version tag ruleset](https://github.com/MillerTom/gmail-imap-mint/rules/31007670) prevents moving or deleting a version tag as soon as it is pushed, even if the build fails. From the intended commit on `main`, push the stable version tag when you are ready for a public release.

```sh
tag="v$(node -p 'require("./package.json").version')"
git tag -a "$tag" -m "$tag"
git push origin "refs/tags/$tag"
```

The tag must match `vMAJOR.MINOR.PATCH`, the package version and a commit on `main`. Only a tag push publishes to GitHub Releases. The [github-releases environment](https://github.com/MillerTom/gmail-imap-mint/deployments/activity_log?environments_filter=github-releases) allows only version tags and records each deployment. The job downloads the same immutable artifact that passed verification and checks the archive and inventory again. Publishing to npm is outside this workflow.

GitHub locks the tag and attached files when the release is published. If a release needs a fix, publish a new version. Run `gh release verify "$tag"` to verify the release and `gh release verify-asset "$tag" <file>` to check a downloaded file against it.

## Verify a build

CI on `main` and version tags produces GitHub build provenance and an SPDX inventory of the runtime dependencies in `package-lock.json`. Consumers can resolve different versions when installing from the registry. Only the signing job can request an identity token. It checks the signature, source commit, source ref and workflow before a release can proceed.

With the downloaded files in an empty directory, run the following commands. On macOS, use `shasum -a 256 -c SHA256SUMS` for the first step.

```sh
sha256sum --check SHA256SUMS
repo=MillerTom/gmail-imap-mint
gh attestation verify ./*.tgz --repo "$repo" --signer-workflow "$repo/.github/workflows/ci.yml"
gh attestation verify ./*.tgz --repo "$repo" --predicate-type https://spdx.dev/Document/v2.3
```

For a release, add `--source-ref refs/tags/vMAJOR.MINOR.PATCH` with the expected version and `--source-digest` with the full commit SHA to each verification command.
