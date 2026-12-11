# Compatibility and acceptance matrix

Inventory rechecked at reference: 67 modules, 13,264 lines, 60 test files, 74 HTML fixtures, 29 MCP tool decorators, 25 listed CLI commands/subcommands. Pending means not ported or validated; no complete migration claim.

| Surface | Capability | Evidence status |
|---|---|---|
| CLI | `login` | Verified: stdout/stderr/exit and resulting keyring entries identical to Python against the mock UFPB (prompted username, `--user`, rejected password, empty stdin) on a shared scratch keyring; interactive tty path and real OS keychain need a live check |
| CLI | `init` | Partial: setup wizard ported with behavior tests mirroring test_setup_wizard.py and calls the ported `sync`; no end-to-end Python parity run of the interactive wizard; writes Python program names (`sigaa`, `sigaa-mcp`) into MCP config/cron/plist exactly as the reference — whether the TS bins should be named instead is a user decision |
| CLI | `sync` | Verified: stdout/stderr/exit, request sequence, login count and resulting store identical to Python against the mock UFPB (baseline, no changes, new items, `--bodies`, rejected login, dropped connection/HTTP 500 with POSTs not resent, changed markup -> parse failure, empty panel with notice, expiry mid-sync, parallel sessions); live UFPB check pending |
| CLI | `classes` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores |
| CLI | `grades` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores (incl. `--class` breakdown) |
| CLI | `curriculum` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `cra` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `extensao` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `selecao-extensao` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `sipac` | Verified against a loopback SIPAC (Python via a test-only SIPAC shim, TS via `transportOrigin`); live check pending |
| CLI | `process` | `sipac process`: verified as above |
| CLI | `search` | `sipac search`: verified as above |
| CLI | `deadlines` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores |
| CLI | `ics` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores; `--out` file write tested |
| CLI | `matricula` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `historico` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `declaracao-vinculo` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `atestado-matricula` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `news` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores (incl. `--mark-seen`) |
| CLI | `materials` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores; `--download`/`--download-all` verified against the mock (file names, bytes, mode 600) |
| CLI | `attendance` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `plan` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `classmates` | Verified against the mock (stdout/stderr/exit, written files and store compared with Python through the shim); live check pending |
| CLI | `whatsnew` | Verified: byte-identical stdout/stderr, exit status and resulting `is_new` state vs Python on synthetic, empty and real (disposable copy) stores (incl. `--mark-seen`, stale-sync warning) |
| CLI | `onboard` | Partial: `probe --from` and `report --from` over local captures verified against Python; `login-probe`, `capture`, `init` (scaffolds a Python provider), `check` (runs the Python test gate) and live `probe` not ported |
| CLI | `watch` | Verified: `--once --json/--jsonl --bodies --fail-on-error` NDJSON byte-identical to Python on the mock scenarios (only `detected_at`/clock stamps normalized); closing `sync` event `changes|no_changes|failed|baseline`; staged `error` events; `watch_state` independent of `is_new`. SIGINT during `sync` uses Node's default handling (no "setup cancelled" line) |
| MCP | `sigaa_list_classes` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_list_professors` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_list_news` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_news_body` | Verified: cached body, not-found, and live fetch + cache of an uncached body identical to Python against the mock |
| MCP | `sigaa_list_materials` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_download_material` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_get_schedule` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_list_grades` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_cra` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_get_curriculum` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_list_extension_participations` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_search_extension_opportunities` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_apply_extension_selection` | Ported; verified only against the mock (never run against SIGAA: it writes) |
| MCP | `sipac_get_public_process` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sipac_search_public_processes` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_get_turma_grades` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_attendance` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_get_course_plan` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_find_classmate` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_list_deadlines` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_get_tarefa_body` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_download_tarefa_anexo` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_export_ics` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_whats_new` | Verified: identical content, structuredContent and isError vs Python stdio server, incl. capability-gate errors |
| MCP | `sigaa_download_historico` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_download_declaracao_vinculo` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_download_atestado_matricula` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_matricula_open_turmas` | Verified against the mock: content, structuredContent, isError, resource links/contents and written files identical to Python; live check pending |
| MCP | `sigaa_sync` | Verified: response identical to Python on the mock; input schema emitted by zod (no pydantic `title`/`default`), as for the other tools |


| Cross-cutting | Status |
|---|---|
| UFPB/UFG portal capability | Offline gate only, no live evidence |
| UFCG provisional | Capability gates match Python (CLI exit 1 / JSON `unsupported`, MCP `isError`); `whatsnew` stays available as in Python |
| CPU, Metal, CUDA challenge mechanisms | CPU ported and verified (including Python cross-runtime byte-for-byte parity); Metal native N-API addon ported and live-verified on Apple Silicon; CUDA N-API addon ported with host-compiled kernel verification (live NVIDIA device test pending NVIDIA hardware) |
| HTTP session | Verified (behavior + Python parity on loopback servers): re-login + single retry on expiry, bounded resends only for GET/navigation postbacks, connect retries, POST form submissions never resent, cp1252 form encoding with refusal of unrepresentable text, downloads with retry-on-auth rules, every hop URL-validated (SSO redirects never followed, sig-arq file host allowed) |
| Institutions | UFPB/UFG/UFCG profiles, navigators, registry, classic and imported-session logins ported with Python parity on fixtures; live acceptance pending |
| Parsers | All 20 `sigaa/parsers/*.py` modules ported on a BeautifulSoup-compatible tree (parse5 with implied elements unwrapped to match lxml on every fixture); fixture parity incl. raised errors; `parse_cra_pdf` ported with a zero-dependency PDF reader matching pypdf layout text on synthetic PDFs (real histórico check pending) |
| SIPAC | Public client + parsers ported (rate limiter, redirects, Retry-After); loopback behavior tests and parser parity; live check pending |
| SigaaClient | Ported; same results and same request sequence as the Python client against the mock in every tested scenario |
| SQLite | Writable store ported (schema, additive migrations with pre-migration backup, repository, `sync_run`, `watch_state`); CLI and MCP open it like Python (`--db`, `SIGAA_DB`, XDG default, created on first use). Keyring-selected active institution read like Python |
| Watch/unread | Ported: deterministic watcher over `watch_state`, separate from `is_new` (Python parity on the mock) |
| Mock UFPB HTTP fixture server | `tests/mock-ufpb/server.ts`: loopback UFPB simulator (logon + ALTCHA verified server-side, portal, turma entry, turma menus, news bodies, events, downloads via file-host redirect, curriculum JSON, matrícula and extension flows) with scenarios (session expiry, dropped connection, HTTP 500, rejected login, empty news, changed markup). The Python reference runs against it unmodified through `tests/support/python-mock-shim/sitecustomize.py`; TS via `tests/support/mock-origin.ts` |
| Keyring | `packages/credentials`: python-keyring compatible adapters (macOS `security`, Linux `secret-tool` with python-keyring's SecretService attributes, null/fail; `PYTHON_KEYRING_BACKEND` honored for null/fail); Settings resolution identical to `sigaa.config` on 51 probed scenarios; active institution and account read from the keyring in CLI and MCP; startup warnings byte-identical. Not ported: keyringrc.cfg, kwallet, Windows (behaves like the fail backend). Real keychain/Secret Service interop needs a live check |
| CLI usage errors and help | Exit status 2 matches argparse (unknown flag, bad choice, global flag after command, missing required, mutually exclusive); usage/help text differs. Uncaught errors print the last traceback line only. `onboard login-probe/capture/init/check` and `onboard probe` without `--from` exit 2 with an explicit not-ported message |
| Hosted mode | Verified: `tools/list` (names, order, pydantic-identical schemas) equals Python's in local and hosted mode; hosted withholds exactly the five disk-writing tools; unknown modes refuse startup. Settings/institution re-resolved per tool call like Python |
| Local package | Alternate names installed under disposable prefix only |
