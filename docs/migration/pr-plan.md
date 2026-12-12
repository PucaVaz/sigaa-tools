# Proposed review stack

Reference: `56cfa26`. This is a plan for reconstructing review boundaries;
the existing local branches and commit history have not been changed.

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
| 10 | Live CLI/MCP and shared MCP argument validation |
| 11 | Argparse-compatible parsing and help |
| 12 | Onboarding, including runtime-generated privacy-test passwords |
| 13 | Packaging, bin cutover and reconciled acceptance evidence |

Include `3b1c52f` (SQLite storage) in PR 3: the existing
`migration/06-altcha-auth` pointer includes it despite the branch name.
Split `89f3a64` so the Python interpreter helper and ALTCHA test update are
available in PR 2, and its store-test update is included in PR 3.
Fold `aff9859` into the store-surface change in PR 3.

Keep later fixes with the feature they repair: `511cd4d` with SIPAC in PR 7,
`3004576` with login in PR 8, and `b2e2564`/`ccf5434` with onboarding in PR 12.
Keep shared Python-compatible helpers before their consumers. Split commits
that mix parser code with clients, rather than assigning all of a branch to
one PR. Flatten merges only while retaining every side-branch change.

Existing endpoint tests do not establish that these proposed trees pass.
Before opening each PR, build and run its tests from a clean checkout with
`SIGAA_REFERENCE_PYTHON` configured. Inspect skips explicitly: the original
authentication endpoint ignores that variable and skips two parity tests.
Run the optional native addon checks separately where hardware is available.
Keep every checkpoint offline; use loopback mocks and synthetic stores.

The historical parser checkpoint `963065f` typechecks, but is not a complete
substitute for constructing and testing PRs 4–7 individually.

## Commit dates and contribution credit

The current 108 migration commits have author and committer dates distributed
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

Choose boundaries for review and merge methods for project history. No dates
or history were changed to adjust the contribution graph.

Sources: [GitHub contribution criteria and author dates](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference),
[missing contributions](https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions).
