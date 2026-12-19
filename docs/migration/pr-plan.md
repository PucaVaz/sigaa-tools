# TypeScript review stack

Reference: `56cfa26`. The `review/ts-01-*` through `review/ts-13-*` branches
implement the review boundaries below. The original `migration/*` branches
remain intact. Transplanted commits retain their original author dates;
merge integration is flattened and split commits carry `Original-Commit`
trailers for traceability.

| PR | Scope |
|---|---|
| 1 | 01–05: documentation, workspace, first cached slice |
| 2 | ALTCHA and UFPB authentication |
| 3 | SQLite store and store-backed CLI/MCP |
| 4 | HTML compatibility model and turma parsers |
| 5 | Portal, academic, extension and SIPAC parsers/presentation |
| 6 | PDF reader and CRA PDF extraction |
| 7 | HTTP/session, institutions, documents, SIPAC client, mock server and SigaaClient |
| 8 | Credentials, settings, login and init |
| 9 | Sync/watch, including timer overflow and interruption cleanup fixes |
| 10 | Live CLI/MCP, offline onboard probe/report and shared MCP argument validation |
| 11 | Argparse-compatible parsing and help |
| 12 | Onboarding, including runtime-generated privacy-test passwords |
| 13 | Packaging, bin cutover and reconciled acceptance evidence |

Include `3b1c52f` (SQLite storage) in PR 3: the existing
`migration/06-altcha-auth` pointer includes it despite the branch name.
Split `89f3a64` so the Python interpreter helper and ALTCHA test update are
available in PR 2, and its store-test update is included in PR 3.
The changes from `aff9859` are included with the store surfaces in PR 3.

Keep later fixes with the feature they repair: `511cd4d` with SIPAC in PR 7,
`3004576` with login in PR 8, and `b2e2564`/`ccf5434` with onboarding in PR 12.
Keep shared Python-compatible helpers before their consumers. Split commits
that mix parser code with clients, rather than assigning all of a branch to
one PR. Flatten merges only while retaining every side-branch change.

## Initial verification before review fixes

Each reconstructed tip was archived into a separate clean directory and ran
`SIGAA_REFERENCE_PYTHON=… npm test` offline, using loopback mocks. The Metal
addon was available; the single skip from PR 2 onward is the NVIDIA device test.
Ruff passes at every tip. The final tip also passes Python pytest (858 passed,
28 skipped) and the six installed-package smoke checks. Stack assembly used offline tests. The earlier live runs on the migration branches are documented in [compatibility](compatibility.md).

| PR | Branch | Passed | Skipped |
|---|---|---:|---:|
| 1 | `review/ts-01-cached-slice` | 5 | 0 |
| 2 | `review/ts-02-authentication` | 42 | 1 |
| 3 | `review/ts-03-sqlite-surfaces` | 56 | 1 |
| 4 | `review/ts-04-html-turma-parsers` | 68 | 1 |
| 5 | `review/ts-05-academic-parsers` | 84 | 1 |
| 6 | `review/ts-06-pdf-cra` | 88 | 1 |
| 7 | `review/ts-07-http-client` | 200 | 1 |
| 8 | `review/ts-08-credentials-setup` | 283 | 1 |
| 9 | `review/ts-09-sync-watch` | 402 | 1 |
| 10 | `review/ts-10-live-surfaces` | 421 | 1 |
| 11 | `review/ts-11-argparse-help` | 424 | 1 |
| 12 | `review/ts-12-onboarding` | 452 | 1 |
| 13 | `review/ts-13-readiness` | 452 | 1 |

The published final tip adds this documentation-only verification record after
testing; its runtime and test files are identical to the tested snapshot.
Future changes to a tip require rerunning its checks.

## Commit dates and contribution credit

The original 108 migration commits have author and committer dates distributed
as 12 commits on each date from 2026-12-04 through 2026-12-12, inclusive,
using their recorded UTC-03:00 offsets. This describes stored metadata;
it is not evidence that work was performed on each date.

GitHub uses author dates for the profile graph. Commits must reach the
repository's default branch (or `gh-pages`), have an author email linked to
the account, and meet the other contribution criteria. Opening stacked PRs
does not itself make all their commits eligible. Preserving commits through
a merge can retain these nine author dates; squashing a stack down to new
commits does not preserve that per-commit date distribution. This stack has
no author dates on December 1–3 or after December 12.

Choose boundaries for review and merge methods for project history. Author dates were preserved from the source commits; no dates were invented
to adjust the contribution graph. Flattened merges and split commits change
the commit counts, while the author dates still span December 4–12.

Sources: [GitHub contribution criteria and author dates](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference),
[missing contributions](https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions).
