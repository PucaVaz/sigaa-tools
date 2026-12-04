# Stage 2: TypeScript migration design and overnight run scope

Author: Puca Vaz
Date: 2026-12-07
Status: Authorized execution scope; independent review pending. Draft for local review.
Reference: PucaVaz/sigaa-tools at 56cfa261502cb13b8125259b0aa30e4ce47b2c1e

## Requested outcome

A stacked set of reviewable pull requests against PucaVaz/sigaa-tools that moves local CLI and local MCP runtime behavior into TypeScript, without delegating academic operations to Python. Preserve the existing Python release/install path while migration is reviewed. Hosted deployment, website, Pi, and WhatsApp are later stages, but the application boundaries must permit those adapters.

The user asked for TDD and authorized using their configured account to capture reference responses for a mock UFPB server. This does not authorize university write actions, public credentials, publishing a package, merging PRs, or deploying.

This proposal specifies the migration scope and review boundaries. Detailed code-level TDD tasks are created from the approved scope before executing each PR.

## Observed baseline

The reference contains 67 Python source modules, 13,264 source lines, 60 test files, 74 HTML fixtures, and 29 decorated MCP tools. The CLI contains 25 named commands/subcommands in its parser, counting sipac process/search separately.

Baseline with default local keyring: 856 passed, 2 failed, 28 skipped. The two missing-credential tests resolved a real configured account. The run was not hermetic. No personal results from that run belong in migration artifacts.

Baseline with PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring:
858 passed, 28 skipped, 11.56 seconds. This is reference evidence, not evidence that any TypeScript implementation passes. Optional skipped hardware tests remain skipped evidence, not verified support.

## Shared-core layout

The target is a TypeScript workspace. Create packages only as their first feature is implemented.

apps/
  cli/src/                 command parsing, terminal rendering, exit codes, local composition
  mcp-local/src/           stdio entry point and local dependency composition

packages/
  core/src/
    domain/                academic models and errors; no I/O
    ports/                 repository and academic-gateway interfaces
    features/              query, sync, unread-feed and watch application operations
  sigaa-client/src/
    http/                  cookies, redirects, retries, form encoding and ViewState
    auth/                  supported password/session flows and CPU challenge handling
    institutions/          profile capabilities, URLs and navigation
    parsers/               HTML/JSON -> normalized academic models
    client/                gateway implementation used by application services
    documents/             fetch academic document bytes and metadata
  storage-sqlite/src/      local schema, migrations and repository implementation
  credentials/src/         local keyring/configuration adapters; never model-facing
  mcp/src/                 tool definitions, input validation, result formatting and dispatch

tests/
  fixtures/               minimized, sanitized reference inputs and expected contracts
  mock-ufpb/              deterministic HTTP university simulator; no real secrets
  compatibility/          Python/TypeScript behavior comparisons
  integration/            real CLI/stdin/stdout and MCP subprocess exercises

docs/migration/           scope matrix, run evidence, compatibility and release notes

Future adapters (not built in Stage 2):
apps/web, apps/worker and apps/student-assistant. Hosted storage and credential implementations replace local adapters rather than changing the core.

### Dependency rules

- CLI and local MCP entry points compose the dependencies.
- CLI calls core services; it does not call MCP tools to perform ordinary operations.
- MCP definitions call the same core services; they do not import CLI handlers.
- Core imports only its models/interfaces and pure helpers. No direct SQLite, keyring, MCP, Pi, WhatsApp, environment lookup, or terminal output.
- University and storage adapters implement core interfaces.
- No runtime package imports Python or launches a Python subprocess.
- Tests may execute Python as a reference; the shipped TypeScript runtime cannot depend on it.
- Context is explicit and scoped to a connection. Never mutate global account environment variables to switch concurrent users.
- Side effects such as writing a download file belong to a capability supplied by the host adapter; document fetching and metadata are reusable.
- MCP's naming and wire serialization stay outside internal domain models.
- Add a dependency check for these package boundaries.

Example responsibility flow:
CLI deadlines -> core listDeadlines(context, filter) -> injected repository.
MCP sigaa_list_deadlines -> same operation -> MCP-specific serialization.
Future Pi tool -> same operation directly when colocated in TypeScript, or through an authenticated transport when deployed separately.

## Compatibility boundary

Preserve:
- Existing MCP tool names and argument semantics, including optional/null filters and accepted turma identifiers.
- Local CLI command/flag names, stdout JSON fields, error exit behavior, environment options and institution selection where exposed today.
- Local stdio MCP and tool exclusion in hosted mode.
- Local operation without the hosted service.
- SQLite import/migration behavior for existing stores, with backups before any schema-changing conversion.
- Supported institution capability gates and password/session login differences.
- Deterministic watch events, staged errors, and separation of watch state from unread flags.
- Explicit confirmation on university write paths.
- Download filename/path restrictions and existing-file protections.

The first TypeScript local MCP preserves local response contracts. Improved hosted envelopes are not mixed into Stage 2 accidentally.

Do not remove pyproject.toml, the sigaa Python package, or Python release automation in this stack. Existing pip/uv release users remain supported. Do not transparently redirect their executable, mutate their installed environment, rewrite their keyring, or migrate their personal database during development.

Document how to test TypeScript from the checkout and how to opt into it after review. Public npm/PyPI publication and eventual Python retirement require separate release decisions.

Hardware-specific Metal/CUDA acceleration needs an explicit compatibility classification: the TypeScript implementation must support the ordinary CPU login path. Do not claim accelerated backends are ported unless they are implemented and verified. Record any unsupported compatibility item rather than silently ignoring a flag.

## PR stack

Each PR bases on the previous branch. Include its dependency, scope, reference commit, tests, evidence gaps, and what a reviewer should inspect. Keep PRs unmerged and do not publish releases.

1. migration/01-contracts-fixtures
   Workspace/tooling, inventory, behavior matrix, normalized domain contracts, sanitized fixture provenance, and hermetic test setup. Ensure clean installs/builds and assert no ambient keyring or university access in ordinary tests.

2. migration/02-transport-auth
   TypeScript HTTP/session handling and supported authentication behavior against the mock UFPB HTTP server. Cover cookie ownership, redirects, bad login, expiry, allowed hosts, navigation state, and CPU challenge vectors.

3. migration/03-parsers-client
   Port institution navigation, parsers and academic client operations using existing sanitized fixtures. Include SIPAC and document parsing/fetch behavior. Distinguish recognized empty pages from changed markup; do not invent unsupported institution coverage.

4. migration/04-storage-services
   SQLite schema compatibility, repositories, synchronization, unread feed, deterministic watch, schedule/calendar operations, and explicit dependency/context composition. Test real temporary databases, duplicate syncs, partial failure, state boundaries, and separate account contexts.

5. migration/05-cli
   Port command parsing, output/JSON formatting, configuration, login/init composition, downloads and live command wiring. Cover installed/built executable subprocess behavior, flags, stdout/stderr, failure exits, and current local compatibility.

6. migration/06-local-mcp
   Port all tool names and arguments over real local MCP transport using the shared core. Test schemas, result contracts, forbidden/withheld tools, safe downloads and opaque document resources. Keep SDK behavior separate from application authorization.

7. migration/07-cutover-evidence
   Integrated regression checks, compatibility matrix, test/coverage and dependency reports, packaging smoke checks, Python release preservation, installation/rollback instructions, and final review packet.

Split an oversized layer further if that makes the stack easier to review. Never label a partially ported surface as full migration. A completed stack means the approved compatibility matrix is covered; unresolved gaps are surfaced explicitly.

## TDD execution policy

For each behavior:
1. Write the TypeScript test from an approved contract or sanitized Python reference fixture.
2. Run it and record the expected behavioral failure.
3. Implement only what is needed to pass.
4. Run the focused test, then related regression tests.
5. Refactor while green.
6. Record the command, result, behavior and commit in the TDD run ledger.

Compilation or missing-module errors alone are not behavioral RED evidence; scaffold the interface and obtain a meaningful assertion failure.

Use semantic assertions for data and structured contracts; do not depend on unstable console snapshots or a live clock. Fix time, isolate storage, generate fake test secrets at runtime, and make test network access fail closed outside the mock server.

A high coverage percentage does not establish parity. The review matrix must connect each command/tool and critical failure mode to meaningful tests.

## Mock UFPB boundary

The simulator replays the HTTP/HTML and navigation behavior the real client consumes. It is not a convenient fake JSON API that bypasses the implementation under test.

Cover independent sessions, cookies, ViewState transitions, class switching, redirects, expired sessions, explicit empty states, malformed pages, upstream timeouts and retryable failures. Make unexpected routes and submissions fail loudly.

Begin with the 74 existing sanitized HTML fixtures. Use the configured account only when a needed behavior lacks suitable evidence. Resolve credentials through the existing private keyring/environment flow without printing them.

Capture privately in ignored work/captures with restricted permissions. Navigation only; no enrollment/extension registration, academic submissions, or changing student state. Retain real class names/codes and public announcements where appropriate, but remove student identities, grades tied to real users, session cookies, credentials, live ViewState and personal documents from reusable fixtures.

Only selected sanitized fixtures enter source control. Privacy checks must fail closed. If login needs interactive verification or a session/account choice that cannot be resolved safely, record that evidence gap rather than guessing.

A passing simulator suite proves behavior against fixtures, not live university compatibility. Report live checks separately.

## Final review packet

- Ordered draft PR links, each with its base.
- Coverage/compatibility matrix for commands, MCP tools, institutions and error paths.
- TDD RED/GREEN ledger and exact verification commands.
- What was implemented, what remains, and any excluded accelerated backends.
- Mock-versus-live verification distinctions.
- Confirmation that shipped TypeScript does not invoke Python.
- Confirmation that legacy Python packaging/tests still work.
- Install/test instructions that do not overwrite the user's working installation.
- No credentials, raw captures, personal databases or academic documents in commits or PR descriptions.

## Execution status and gate

The handoff authorizes local implementation and commits, not release or remote operations. Fresh-context reviews must complete before dependent implementation. The hosted deadline envelope is excluded.

## Decision record

Use additive TypeScript packages and alternate local executable names during review; do not replace the Python executables. Prefer a single shared core to duplicated CLI/MCP behavior; a Python bridge is rejected because it defeats runtime independence. Preserve SQLite schema and use disposable copies for compatibility tests. Unverified behaviors remain explicitly unavailable, never successful empty responses. No live account actions are necessary for the initial offline tranche.

## Review groups (supersedes the earlier seven-way grouping)

1. migration/01-documentation
2. migration/02-foundation
3. migration/03-adapters
4. migration/04-surfaces
5. migration/05-verification

Each bases on the preceding local branch; no remote changes.
