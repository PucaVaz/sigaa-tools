# Compatibility and acceptance matrix

Inventory rechecked at reference: 67 modules, 13,264 lines, 60 test files, 74 HTML fixtures, 29 MCP tool decorators, 25 listed CLI commands/subcommands. Status at `migration/12-readiness`: every CLI command and all 29 MCP tools are ported; parity is proven offline (fixtures, loopback mock UFPB/SIPAC, disposable store copies). No live SIGAA/SIPAC run has been made, so "Verified" means verified against the Python reference offline; live acceptance remains open (see rows).

| Surface | Capability | Evidence status |
|---|---|---|
| CLI | `login` | Verified: stdout/stderr/exit and resulting keyring entries identical to Python against the mock UFPB (prompted username, `--user`, rejected password, empty stdin) on a shared scratch keyring; interactive tty path and real OS keychain need a live check |
| CLI | `init` | Partial: setup wizard ported with behavior tests mirroring test_setup_wizard.py and calls the ported `sync`; no end-to-end Python parity run of the interactive wizard; writes Python program names (`sigaa`, `sigaa-mcp`) into MCP config/cron/plist exactly as the reference. Decided 2026-12-11: keep Python's names, because the TS bins take those names at cutover (done locally on `migration/13-finish`); the `uvx` entry still fetches the Python package |
| CLI | `sync` | Verified: stdout/stderr/exit, request sequence, login count and resulting store identical to Python against the mock UFPB (baseline, no changes, new items, `--bodies`, rejected login, dropped connection/HTTP 500 with POSTs not resent, changed markup -> parse failure, empty panel with notice, expiry mid-sync, parallel sessions); live UFPB check pending |
| CLI | `classes` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores |
| CLI | `grades` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores (incl. `--class` breakdown) |
| CLI | `curriculum` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `cra` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `extensao` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `selecao-extensao` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `sipac` | Verified against a loopback SIPAC (Python via a test-only SIPAC shim, TS via `transportOrigin`); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `process` | `sipac process`: verified as above |
| CLI | `search` | `sipac search`: verified as above |
| CLI | `deadlines` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores |
| CLI | `ics` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores; `--out` file write tested |
| CLI | `matricula` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `historico` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `declaracao-vinculo` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `atestado-matricula` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `news` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores (incl. `--mark-seen`) |
| CLI | `materials` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores; `--download`/`--download-all` verified against the mock (file names, bytes, mode 600) |
| CLI | `attendance` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `plan` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `classmates` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| CLI | `whatsnew` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores (incl. `--mark-seen`, stale-sync warning) |
| CLI | `onboard` | Partial: `probe --from` and `report --from` over local captures verified against Python; `login-probe`, `capture`, `init` (scaffolds a Python provider), `check` (runs the Python test gate) and live `probe` not ported |
| CLI | `watch` | Verified: `--once --json/--jsonl --bodies --fail-on-error` NDJSON byte-identical to Python on the mock scenarios (only `detected_at`/clock stamps normalized); closing `sync` event `changes|no_changes|failed|baseline`; staged `error` events; `watch_state` independent of `is_new`. SIGINT during `sync` uses Node's default handling (no "setup cancelled" line) |
| MCP | `sigaa_list_classes` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_list_professors` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_list_news` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_news_body` | Verified: cached body, not-found, and live fetch + cache of an uncached body identical to Python against the mock |
| MCP | `sigaa_list_materials` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_download_material` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_get_schedule` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_list_grades` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_cra` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_get_curriculum` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_list_extension_participations` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_search_extension_opportunities` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_apply_extension_selection` | Ported; verified only against the mock (never run against SIGAA: it writes) |
| MCP | `sipac_get_public_process` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sipac_search_public_processes` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_get_turma_grades` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_attendance` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_get_course_plan` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_find_classmate` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_list_deadlines` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_tarefa_body` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_download_tarefa_anexo` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_export_ics` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_whats_new` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_download_historico` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_download_declaracao_vinculo` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_download_atestado_matricula` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_matricula_open_turmas` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live-verified at UFPB/SIPAC on 2026-12-11 (see live verification below) |
| MCP | `sigaa_sync` | Verified: response identical to Python on the mock; input schema emitted by zod (no pydantic `title`/`default`), as for the other tools |


| Cross-cutting | Status |
|---|---|
| UFPB/UFG portal capability | Offline gate only, no live evidence |
| UFCG provisional | Capability gates match Python (CLI exit 1 / JSON `unsupported`, MCP `isError`); `whatsnew` stays available as in Python |
| CPU, Metal, CUDA challenge mechanisms | CPU ported and verified (including Python cross-runtime byte-for-byte parity); Metal native N-API addon ported and live-verified on Apple Silicon; CUDA N-API addon ported with host-compiled kernel verification (live NVIDIA device test pending NVIDIA hardware) |
| HTTP session | Verified (behavior + Python parity on loopback servers): re-login + single retry on expiry, bounded resends only for GET/navigation postbacks, connect retries, POST form submissions never resent, cp1252 form encoding with refusal of unrepresentable text, downloads with retry-on-auth rules, every hop URL-validated (SSO redirects never followed, sig-arq file host allowed) |
| Institutions | UFPB/UFG/UFCG profiles, navigators, registry, classic and imported-session logins ported with Python parity on fixtures; live acceptance pending |
| Parsers | All 20 `sigaa/parsers/*.py` modules ported on a BeautifulSoup-compatible tree (parse5 with implied elements unwrapped to match lxml on every fixture); fixture parity incl. raised errors; `parse_cra_pdf` ported with a zero-dependency PDF reader matching pypdf layout text on synthetic PDFs (real histórico check pending) |
| SIPAC | Public client + parsers ported (rate limiter, redirects, Retry-After); loopback behavior tests and parser parity; live-verified 2026-12-11 after adding the session cookie jar |
| SigaaClient | Ported; same results and same request sequence as the Python client against the mock in every tested scenario |
| SQLite | Writable store ported (schema, additive migrations with pre-migration backup, repository, `sync_run`, `watch_state`); CLI and MCP open it like Python (`--db`, `SIGAA_DB`, XDG default, created on first use). Keyring-selected active institution read like Python |
| Watch/unread | Ported: deterministic watcher over `watch_state`, separate from `is_new` (Python parity on the mock) |
| Mock UFPB HTTP fixture server | `tests/mock-ufpb/server.ts`: loopback UFPB simulator (logon + ALTCHA verified server-side, portal, turma entry, turma menus, news bodies, events, downloads via file-host redirect, curriculum JSON, matrícula and extension flows) with scenarios (session expiry, dropped connection, HTTP 500, rejected login, empty news, changed markup). The Python reference runs against it unmodified through `tests/support/python-mock-shim/sitecustomize.py`; TS via `tests/support/mock-origin.ts` |
| Keyring | `packages/credentials`: python-keyring compatible adapters (macOS `security`, Linux `secret-tool` with python-keyring's SecretService attributes, null/fail; `PYTHON_KEYRING_BACKEND` honored for null/fail); Settings resolution identical to `sigaa.config` on 51 probed scenarios; active institution and account read from the keyring in CLI and MCP; startup warnings byte-identical. Not ported: keyringrc.cfg, kwallet, Windows (behaves like the fail backend). Real keychain/Secret Service interop needs a live check |
| CLI usage errors and help | Exit status 2 matches argparse (unknown flag, bad choice, global flag after command, missing required, mutually exclusive); usage/help text differs. Uncaught errors print the last traceback line only. `onboard login-probe/capture/init/check` and `onboard probe` without `--from` exit 2 with an explicit not-ported message |
| Hosted mode | Verified: `tools/list` (names, order, pydantic-identical schemas) equals Python's in local and hosted mode; hosted withholds exactly the five disk-writing tools; unknown modes refuse startup. Settings/institution re-resolved per tool call like Python |
| Local package | `npm run smoke:pack`: `npm pack` + offline install into a disposable prefix; installed `sigaa` (help, store command, credential error) and `sigaa-mcp` (29 tools local, 24 hosted, store tool call) pass. Bins carry the Python program names (local cutover, `migration/13-finish`); nothing installed globally, not published |

## Live verification (2026-12-11)

Python `sigaa`/`sigaa-mcp` (reference at `56cfa26`) and the TS bins ran against real UFPB SIGAA and SIPAC with the user's keyring credentials, each side on its own `.backup` copy of the user's store (deleted afterwards). Only exit codes, sizes, hashes and differing JSON paths were compared; no content was recorded.

- Identical: `sync --bodies --json` (TS read the keyring entries Python wrote), `curriculum`, `cra`, `extensao`, `selecao-extensao`, `matricula` (listing), `attendance`, `plan`, `classmates`, `sipac process`, `sipac search` (incl. page 2), `materials --download` (byte-identical files).
- Differ only in run timestamps: `watch --once --bodies --json --fail-on-error` (`detected_at`), `whatsnew --json` (`last_sync.started_at`).
- Differ only in per-request server content: `historico` (verification code and footer in the PDF text; `parseCraPdf` equals Python's `parse_cra_pdf` on both copies), `declaracao-vinculo` (authentication code), `atestado-matricula` (authentication code and server node).
- MCP: `tools/list` identical (29 tools); identical results for `sigaa_get_news_body` (live fetch of an uncached body), `sigaa_get_cra`, `sigaa_get_curriculum`, `sigaa_list_extension_participations`, `sigaa_search_extension_opportunities`, `sigaa_get_attendance`, `sigaa_get_course_plan`, `sigaa_find_classmate`, `sigaa_matricula_open_turmas`, `sigaa_get_tarefa_body`, `sigaa_download_tarefa_anexo`, `sipac_get_public_process`, `sipac_search_public_processes`, `sigaa_sync`; `sigaa_download_material` wrote byte-identical files and differs only in the side's own download path.
- Found and fixed: the TS SIPAC client sent no cookies, so SIPAC rejected the search POST (404 at `/public/public/`); it now keeps a cookie jar like `httpx.Client`.
- Interactive `login` on a real pseudo-terminal with the null keyring (nothing stored): first run found TS echoing the password (fixed in `5f91714`); afterwards the transcript is byte-identical to Python.
- MCP `sigaa_download_historico`, `sigaa_download_declaracao_vinculo`, `sigaa_download_atestado_matricula`: same content blocks and structured fields; only `size` (per-request document) and `resource_uri` (random per download on both sides) differ; text identical with digits masked.
- Mid-flow session expiry: after `listTurmas`, every session cookie was overwritten, then `getAttendance` for DSCO00022 ran. Both sides logged in again exactly once and returned identical attendance.
- Not run live: UFG/UFCG, write actions (`matricula --select/--confirm`, `selecao-extensao --apply/--confirm`, `sigaa_apply_extension_selection`).

