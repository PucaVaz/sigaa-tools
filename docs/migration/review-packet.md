# Stage 2 local review packet — incomplete migration

Execution: December 7, 2026 (user-local). Reference 56cfa261502cb13b8125259b0aa30e4ce47b2c1e. No live account access, no remote actions. This stack is a reviewable first offline slice, not a drop-in replacement. The remaining high-level migration plan failed implementation-readiness review; only the cached-deadline slice was specified down to code-level tasks. Authentication/challenge automation and academic write paths are not implemented.

## Local branches

| Branch | Base | Tip before packet |
|---|---|---|
| migration/01-documentation | reference main | ac0fef2 |
| migration/02-foundation | migration/01-documentation | 30b9341 |
| migration/03-adapters | migration/02-foundation | 4b5b4fc |
| migration/04-surfaces | migration/03-adapters | b22e24e |
| migration/05-verification | migration/04-surfaces | 94379de |

The last branch also contains the packet commit. Run git rev-parse migration/05-verification for the final tip; a self-containing commit cannot state its own hash.

## Verification

- Reference inventory rechecked: 67 Python modules, 13,264 lines, 60 tests, 74 HTML fixtures, 29 decorated tools.
- Python: `uv run --offline --frozen --extra dev --extra mcp pytest -q` attempted with isolated home, null keyring and proxy settings, failed before tests because existing uv cache was not writable. Reused the existing read-only reference interpreter: `../python-reference/.venv/bin/python -m pytest -q` with env -i, isolated HOME, SIGAA_DB, PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring, HTTP_PROXY/HTTPS_PROXY/ALL_PROXY=http://127.0.0.1:1 and NO_PROXY=localhost,127.0.0.1. Result: 858 passed, 28 skipped, 10.83s. Proxy settings are not a process-wide network firewall.
- TypeScript: Node v26.8.2; npm 11.19.1; `npm ci --offline --cache ../npm-cache --ignore-scripts` installed 98 packages from copied cache. `npm run typecheck`, `npm run build`, `npm run lint` and `npm test` exited 0. Lint is a static import boundary check, not a full ESLint rule suite. Four tests passed, zero failed. No mock HTTP server exists.
- Python protocol probe: synthetic Python-created database and real stdio client returned per-row text JSON and structuredContent.result, isError false. TypeScript matches tested semantic response.
- `npm pack --offline --cache ../npm-cache --pack-destination ../package-smoke --json` produced a private review tarball; `npm install --prefix ../package-smoke/install --offline --cache ../npm-cache --ignore-scripts ../package-smoke/sigaa-tools-ts-review-0.0.0.tgz` installed into isolated prefix. Installed sigaa-ts returned expected JSON on synthetic Python-created database. Installed sigaa-mcp-ts initialized, listed one tool and returned expected structuredContent and item text on same database. No Python code invoked at runtime by this slice.
- `git diff --stat 56cfa26 -- sigaa pyproject.toml uv.lock .github` empty; Python release sources unchanged. Python packaging build/install not independently re-run.
- See tdd-ledger.md for observed RED/GREEN outcomes; review-findings.md for independent findings. Stage 9 full readiness failed; first-slice re-audit findings addressed but not independently re-audited a second time. Stage 9 style review not run.
- No live or mock university authentication tests, no full fixture privacy audit, no claim of support for a new institution.

## Compatibility and gaps

See compatibility.md: 1 CLI command and 1 MCP tool partially verified; remaining 24 CLI names and 28 MCP tools unimplemented. No stubs advertised. Explicit DB and institution selection only; real keyring and automatic discovery not ported. Missing DB fails instead of initializing. No sync, watch, unread, parsers, navigation, HTTP, credentials, downloads, write operations, enrollment, acceleration or complete schema migration. Local mode only; hosted mode refuses startup.

## Review/install and rollback

In this worktree, use Node >=24, npm ci and npm run build. Run `node dist/apps/cli/src/main.js --db /path/to/disposable-copy.db deadlines --json`. For MCP start `node dist/apps/mcp-local/src/main.js` with SIGAA_DB pointing to the disposable copy; set SIGAA_INSTITUTION explicitly for non-default institution. Do not replace the user's installed CLI or MCP configuration; retain Python installation. Remove isolated package prefix to roll back the review install. Never run against a personal database during review.

## Resume checklist
1. Resolve full-migration review blockers in code-level plans per behavior. Use existing reference tests and inspect exact flags/schemas.
2. Add strict fixture privacy audit and hermetic network harness; build mock HTML server for permitted academic operations, no real-account dependence.
3. Expand read-only cached queries, schedule and calendar, then transactional storage compatibility and duplicate/partial sync/watch/unread semantics via RED/GREEN.
4. Implement permitted transport/session/navigation and parsers, document handling and isolated credential adapter; retain unsupported authentication/challenge and academic write paths as explicit gaps, not false compatibility.
5. Port remaining supported CLI/MCP handlers one contract at a time; compare subprocess results against the Python reference using copies.
6. Verify packaging and all regression tests, Python build/install, full boundary/static checks, exact tool/command matrix, and independent readiness review before claiming completion.
7. Wait for user review before any remote PR creation, push, merge, release or deployment.

## ALTCHA CAPTCHA-solving and UFPB login flow

The ALTCHA v2 proof-of-work solver and UFPB password-login captcha flow have been ported to TypeScript with zero new npm dependencies and zero Python invocation at runtime:

- **Staged domain errors** (`packages/core/src/domain/errors.ts`): pure core error hierarchy (`CaptchaError`, `LoginRejectedError`, `MissingCredentialsError`, `UnrecognizedPageError`, `UnsafeUrlError`, `NetworkError`, `SsoRedirectError`, `errorStage`).
- **Core & CPU solver** (`packages/sigaa-client/src/auth/altcha.ts`): `parseChallenge`, `solve` (`node:crypto` `pbkdf2Sync` for `PBKDF2/SHA-256`, `SHA-384`, `SHA-512`), `solveChallenge` (`SIGAA_ALTCHA_BACKEND=auto|cpu|metal|cuda` with fallback and remaining-timeout accounting), and `formFieldValue` (exact ALTCHA widget 3.5.0 base64 JSON payload). Cross-runtime parity verified byte-for-byte against the Python reference.
- **Optional Metal GPU backend** (`packages/sigaa-client/src/auth/altcha-metal.ts`, `packages/sigaa-client/native/altcha_metal.mm`, built via `npm run build:metal`): compiles the embedded MSL SHA-256 PBKDF2 shader at runtime, self-checks on startup, re-verifies winning counters on CPU, and degrades cleanly to CPU when unbuilt or on unsupported prefixes/hardware. Live-verified on Apple Silicon (including 120 concurrent solves across 6 `worker_threads`).
- **Optional CUDA GPU backend** (`packages/sigaa-client/src/auth/altcha-cuda.ts`, `packages/sigaa-client/native/altcha_cuda.cpp`, built via `npm run build:cuda`): dynamically loads `libcuda` and `libnvrtc` at runtime, compiles the embedded CUDA C kernel with hex-digit prefix comparison (1..32 digits, supporting odd lengths), self-checks on startup, and re-verifies winning counters on CPU. Kernel verified via host C++ compilation across all word/nibble alignments; live NVIDIA GPU execution remains to be verified on an NVIDIA host.
- **UFPB login integration** (`packages/sigaa-client/src/parsers/authentication.ts`, `packages/sigaa-client/src/institutions/ufpb.ts`, `packages/sigaa-client/src/http/client.ts`, `packages/sigaa-client/src/auth/ufpb-login.ts`): `<altcha-widget>` HTML parser, strict origin/HTTPS URL validator, per-session cookie-jar HTTP client, browser-session cookie rejection, and full login flow verified against a loopback mock UFPB HTTP server. OS keyring integration, the `login` CLI subcommand, and live university end-to-end verification remain pending.
