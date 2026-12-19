# Compatibility and acceptance matrix

## Running comparisons

Use Node 24 and CPython 3.13.12 for parity tests. The help snapshots follow
3.13 argparse and cookie parsing depends on patch-level changes. The Python
package still supports 3.11 and newer. Without a reference interpreter, the
comparison tests can skip.

```sh
uv sync --locked --python 3.13.12 --extra mcp --extra dev
npm ci
SIGAA_REFERENCE_PYTHON="$PWD/.venv/bin/python" npm test
```

## Coverage

Inventory rechecked at reference: 67 modules, 13,264 lines, 60 test files, 74 HTML fixtures, 29 MCP tool decorators, 25 listed CLI commands/subcommands. Status at `migration/13-finish`: every CLI command and all 29 MCP tools are ported. Offline parity is established for the tested scenarios (fixtures, loopback mock UFPB/SIPAC, disposable store copies), rather than every possible input. The live verification sections record UFPB/SIPAC checks from 2026-12-11 and 2026-12-12; these historical checks were not repeated during the offline review fixes. Live acceptance remains open for UFG/UFCG, submitting write actions, CUDA hardware, and OS keyring write interoperability.

| Surface | Capability | Evidence status |
|---|---|---|
| CLI | `login` | Verified: stdout/stderr/exit and resulting keyring entries identical to Python against the mock UFPB (prompted username, `--user`, rejected password, empty stdin) on a shared scratch keyring; interactive tty transcript verified at UFPB on 2026-12-11 with the null backend; real OS keychain write interoperability remains pending |
| CLI | `init` | Verified live 2026-12-12: the whole interactive wizard on a real pty against UFPB (null keyring, and a failing keyring for the `.env` branch), throwaway HOME and cwd; transcript, `.mcp.json`, launchd plist and `.env` template byte-identical to Python; writes Python program names (`sigaa`, `sigaa-mcp`) into MCP config/cron/plist exactly as the reference. Decided 2026-12-11: keep Python's names, because the TS bins take those names at cutover (done locally on `migration/13-finish`); the `uvx` entry still fetches the Python package |
| CLI | `sync` | Verified: stdout/stderr/exit, request sequence, login count and resulting store identical to Python against the mock UFPB (baseline, no changes, new items, `--bodies`, rejected login, dropped connection/HTTP 500 with POSTs not resent, changed markup -> parse failure, empty panel with notice, expiry mid-sync, parallel sessions); live-verified at UFPB on 2026-12-11 (see below) |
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
| CLI | `onboard` | Verified offline: `probe --from`, `report --from`; `capture` and live `probe` (stdout/stderr/exit and every written file incl. `manifest.json`/`identity.json` and modes identical to Python against the mock UFPB; only the capture timestamp and sandbox path normalized); `login-probe` (mock + URL refusals). TS equivalents, decided by the user: `init` scaffolds `packages/sigaa-client/src/institutions/<key>.ts` (every step throws `NavigationError "<key> <step> requires live onboarding captures"`, empty capabilities, provisional, navigator class `PendingNavigator`) plus `tests/fixtures/<key>/.gitkeep`, and edits the static `registry.ts` deterministically (import + `MODULES` entry in code-point order); same key/host validation and messages as Python (incl. "short Python module name"); generated module compiles and registers. `check` runs the same privacy scan (findings identical to Python's `privacy_findings`), git and probe checks, but `npm test`/`npm run lint` as checks `test`/`lint`. Live checks at other institutions remain pending; live 2026-12-12 against UFPB: `login-probe` (`--institution`, `--url`), `capture` (same 29 files, modes and manifest except per-session `sha256`), live `probe`, `probe --from`/`report --from` on both sides' captures identical to Python; `init` + `check` dry run in throwaway clones: same unresolved/uncaptured features and private-data finding as Python (TS checks `test`/`lint`); TS-only refusal (user decision 2026-12-12): `init` also refuses keys that are JavaScript reserved words or clash with a name declared in `registry.ts`, since the key becomes an identifier there |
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
| MCP | `sigaa_apply_extension_selection` | Ported; verified against the mock; live 2026-12-12 with `confirm=false` (form opened and described, nothing submitted) identical to Python. The submitting path is never run live |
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
| MCP | `sigaa_sync` | Verified: response identical to Python on the mock; advertised schema matches Python, including Pydantic titles/defaults, through the shared tool registry |
| CLI | `messages` | **TS-only** (no Python equivalent; see "TS-only features"): offline tests against the mock UFPB; live-verified at UFPB on 2026-12-19 |
| MCP | `sigaa_list_messages` | **TS-only**: offline tests against the mock UFPB (local and hosted mode) |
| MCP | `sigaa_get_message` | **TS-only**: offline tests against the mock UFPB (local and hosted mode) |


| Cross-cutting | Status |
|---|---|
| UFPB/UFG portal capability | Offline capability gates verified for both; UFPB live checks recorded below, UFG live acceptance pending |
| UFCG provisional | Capability gates match Python (CLI exit 1 / JSON `unsupported`, MCP `isError`); `whatsnew` stays available as in Python |
| CPU, Metal, CUDA challenge mechanisms | CPU ported and verified (including Python cross-runtime byte-for-byte parity); Metal native N-API addon ported and live-verified on Apple Silicon; CUDA N-API addon ported with host-compiled kernel verification (live NVIDIA device test pending NVIDIA hardware) |
| HTTP session | Verified (behavior + Python parity on loopback servers): re-login + single retry on expiry, bounded resends only for GET/navigation postbacks, connect retries, POST form submissions not resent after transport failures (an explicit authentication bounce can still trigger the reference's re-login/retry), cp1252 form encoding with refusal of unrepresentable text, downloads with retry-on-auth rules, every hop URL-validated (SSO redirects never followed, sig-arq file host allowed) |
| Institutions | UFPB/UFG/UFCG profiles, navigators, registry, classic and imported-session logins ported with Python parity on fixtures; UFPB live-verified below, UFG/UFCG live acceptance pending |
| Parsers | All 20 `sigaa/parsers/*.py` modules ported on a BeautifulSoup-compatible tree (parse5 with implied elements unwrapped to match lxml on every fixture); fixture parity incl. raised errors; `parse_cra_pdf` ported with a zero-dependency PDF reader matching pypdf layout text on synthetic PDFs (real histórico extraction compared with Python on both downloaded copies on 2026-12-11; private PDFs are not retained as fixtures) |
| SIPAC | Public client + parsers ported (rate limiter, redirects, Retry-After); loopback behavior tests and parser parity; live-verified 2026-12-11 after adding the session cookie jar |
| SigaaClient | Ported; same results and same request sequence as the Python client against the mock in every tested scenario |
| SQLite | Writable store ported (schema, additive migrations with pre-migration backup, repository, `sync_run`, `watch_state`); CLI and MCP open it like Python (`--db`, `SIGAA_DB`, XDG default, created on first use). Keyring-selected active institution read like Python |
| Watch/unread | Ported: deterministic watcher over `watch_state`, separate from `is_new` (Python parity on the mock). Offline subprocess regression tests cover releasing the sleep timer on interruption and intervals exceeding Node's timer limit. The CLI already forced exit after interruption before this cleanup fix. |
| Mock UFPB HTTP fixture server | `tests/mock-ufpb/server.ts`: loopback UFPB simulator (logon + ALTCHA verified server-side, portal, turma entry, turma menus, news bodies, events, downloads via file-host redirect, curriculum JSON, matrícula and extension flows) with scenarios (session expiry, dropped connection, HTTP 500, rejected login, empty news, changed markup). The Python reference runs against it unmodified through `tests/support/python-mock-shim/sitecustomize.py`; TS via `tests/support/mock-origin.ts` |
| Keyring | `packages/credentials`: python-keyring compatible adapters (macOS `security`, Linux `secret-tool` with python-keyring's SecretService attributes, null/fail; `PYTHON_KEYRING_BACKEND` honored for null/fail); Settings resolution identical to `sigaa.config` on 51 probed scenarios; active institution and account read from the keyring in CLI and MCP; startup warnings byte-identical. Not ported: keyringrc.cfg, kwallet, Windows (behaves like the fail backend). Real keychain/Secret Service interop needs a live check |
| CLI usage errors and help | Verified: `apps/cli/src/args.ts` ports Python 3.13 argparse (O/A pattern parsing, abbreviations, `--opt=value`, `type`, `choices`, `nargs="+"`, required options/positionals, mutually exclusive groups, sub-parsers) and HelpFormatter + textwrap. `-h`/`--help` of the program and every command and sub-command at COLUMNS 40/80/132, the no-command help and 37 representative usage errors are byte-identical to the reference with the same exit status (`tests/integration/cli-help.test.ts`, 139 cases); width read like `shutil.get_terminal_size` (COLUMNS, then a terminal stdout, else 80). Uncaught errors still print the last traceback line only |
| MCP arguments | Reference-compatible coercion for boolean/integer JSON inputs and Pydantic 2.13 validation messages; offline parity covers accepted values, invalid values, nullable arguments, missing required fields, multiple errors and enum errors (`tests/compatibility/mcp-arguments.test.ts`, `tests/integration/mcp-validation.test.ts`). Schemas are advertised separately from validation. |
| Hosted mode | Verified: `tools/list` (names, order, pydantic-identical schemas) equals Python's in local and hosted mode; hosted withholds exactly the five disk-writing tools; unknown modes refuse startup. Settings/institution re-resolved per tool call like Python |
| Local package | `npm run smoke:pack`: `npm pack` + offline install into a disposable prefix; installed `sigaa` (help, store command, credential error) and `sigaa-mcp` (29 tools local, 24 hosted, store tool call) pass. Bins carry the Python program names (local cutover, `migration/13-finish`); nothing installed globally, not published |

## TS-only features

Features the Python reference does not have. They cannot be compared with it, so their evidence is offline tests against the mock UFPB plus a live check. They are kept apart from the reference surface: `TS_ONLY_COMMANDS` (`apps/cli/src/ts-only-commands.ts`) and `TS_ONLY_TOOL_ORDER` (`packages/mcp/src/ts-only-tools.ts`) list them after the reference's commands and tools, and every Python parity run loads `tests/support/reference-surface.ts`, which empties both lists, so help text, usage errors and `tools/list` are still compared byte for byte. Their configuration stays outside `InstitutionProfile` and the capability table, which are compared with Python field by field.

### Caixa Postal (messages)

- Surfaces: `sigaa messages [--unread] [--json]`, `sigaa messages show <id> [--json]`; MCP `sigaa_list_messages(unread_only=false)` and `sigaa_get_message(message_id)`, also in hosted mode (they write no files). Read-only: nothing sends, replies, forwards, removes or marks a message, and no tool for that exists.
- Navigation (`packages/sigaa-client/src/institutions/mailbox.ts`, `SigaaClient.listMessages`/`getMessage`): `GET /sigaa/abrirCaixaPostal.jsf?sistema=2` redirects with a one-time key to `https://sigadmin.ufpb.br/cxpostal/verCaixadeEntrada.jsf`, the inbox. A UFPB session therefore allows `sigadmin.ufpb.br` as one more host (same HTTPS, port and credential checks); the UFPB profile itself is unchanged. A message opens with the inbox form's postback to `/cxpostal/caixa_postal.jsf`, replaying only that row's view link with the form's selects at their rendered values; the mark-message menu must default to its no-op choice or the postback is refused.
- Side effect, observed live: opening an unread message marks it read in SIGAA, as it does in a browser.
- Parsing (`packages/sigaa-client/src/parsers/messages.ts`): a list is returned only when its rows match SIGAA's "N Registro(s) Encontrado(s)" count; a missing count, a mismatch (including a second page, which is not supported), a row that is neither read nor unread, or a page without the inbox table raises a parse error. Read and unread rows use different element ids; both variants were captured live. Bodies stored through JavaScript `escape()` are decoded. The recipient (the student) is never returned.
- Not supported: UFG and UFCG (`<key>: unsupported feature messages`), the Caixa de Saída and Lixeira, attachments, inbox pagination, and the class forum ("Fórum de cursos" on the portal), which is a separate feature. Class announcements remain `news`.
- Evidence gaps: no live empty inbox was captured, so `caixa_postal_inbox_empty.html` (zero rows, count 0) is synthetic, as is `caixa_postal_inbox_changed_markup.html`. MCP tools were not run live.
- Live check 2026-12-19 against UFPB with the keyring account (store not opened): `sigaa messages` listed the same three messages, ids, dates, senders and read flags as the portal's inbox; `--unread` returned the two unread ones; `messages show` returned the full subject, sender name and unit, date and body, and the body equalled the text of the e-mail notice SIGAA sent for the same message. The first live run failed closed with a parse error (the read-row variant, see the ledger) instead of returning a list.

## Live verification (2026-12-11)

Python `sigaa`/`sigaa-mcp` (reference at `56cfa26`) and the TS bins ran against real UFPB SIGAA and SIPAC with the user's keyring credentials, each side on its own `.backup` copy of the user's store (deleted afterwards). Only exit codes, sizes, hashes and differing JSON paths were compared; no content was recorded.

- Identical: `sync --bodies --json` (TS read the keyring entries Python wrote), `curriculum`, `cra`, `extensao`, `selecao-extensao`, `matricula` (listing), `attendance`, `plan`, `classmates`, `sipac process`, `sipac search` (incl. page 2), `materials --download` (byte-identical files).
- Differ only in run timestamps: `watch --once --bodies --json --fail-on-error` (`detected_at`), `whatsnew --json` (`last_sync.started_at`).
- Differ only in per-request server content: `historico` (verification code and footer in the PDF text; `parseCraPdf` equals Python's `parse_cra_pdf` on both copies), `declaracao-vinculo` (authentication code), `atestado-matricula` (authentication code and server node).
- MCP: `tools/list` identical (29 tools); identical results for `sigaa_get_news_body` (live fetch of an uncached body), `sigaa_get_cra`, `sigaa_get_curriculum`, `sigaa_list_extension_participations`, `sigaa_search_extension_opportunities`, `sigaa_get_attendance`, `sigaa_get_course_plan`, `sigaa_find_classmate`, `sigaa_matricula_open_turmas`, `sigaa_get_tarefa_body`, `sigaa_download_tarefa_anexo`, `sipac_get_public_process`, `sipac_search_public_processes`, `sigaa_sync`; `sigaa_download_material` wrote byte-identical files and differs only in the side's own download path.
- Found and fixed: the TS SIPAC client sent no cookies, so SIPAC rejected the search POST (404 at `/public/public/`); it now keeps a cookie jar like `httpx.Client`.
- Interactive `login` on a real pseudo-terminal with the null keyring (nothing stored): first run found TS echoing the password (fixed in `3004576`); afterwards the transcript is byte-identical to Python.
- MCP `sigaa_download_historico`, `sigaa_download_declaracao_vinculo`, `sigaa_download_atestado_matricula`: same content blocks and structured fields; only `size` (per-request document) and `resource_uri` (random per download on both sides) differ; text identical with digits masked.
- Mid-flow session expiry: after `listTurmas`, every session cookie was overwritten, then `getAttendance` for DSCO00022 ran. Both sides logged in again exactly once and returned identical attendance.
- Not run live: UFG/UFCG, and the submitting step of write actions (`matricula --select/--confirm`, `selecao-extensao --apply --confirm`, `sigaa_apply_extension_selection` with `confirm=true`).

## Live verification (2026-12-12)

Same method (each side on its own `.backup` copy or throwaway HOME, deleted afterwards; only equality, sizes and masked text compared).

- `onboard login-probe --institution ufpb --json` and `--url https://sigaa.ufpb.br/sigaa/logon.jsf`: identical.
- `onboard capture --institution ufpb --json`: identical stdout; both write the same 29 files (directory 0700, files 0600); `identity.json` identical; `manifest.json` identical except `sha256` of 22 pages that embed per-session values.
- `onboard probe --from` and `onboard report --from` on each side's capture, run by both implementations: identical; live `onboard probe`: identical except `captured_at`.
- `onboard init` + `onboard check --base HEAD` in throwaway clones: the first run found that a TS scaffold always failed `npm test` and left the key unknown to store-side commands (fixed in `b2e2564`). Afterwards TS `checks` are `test: 0, lint: 0`, unresolved and uncaptured features equal Python's, a staged capture is reported as an `identity` finding on both sides, and `classes` with the new key fails with Python's `unsupported feature portal`. (Python's own `pytest` check failed one test only because the clone saw the real keyring.)
- `selecao-extensao --apply <id>` without `--confirm`, JSON and text, two open opportunities, and MCP `sigaa_apply_extension_selection` with `confirm=false`: identical.
- `init` wizard on a real pty, every offer accepted: transcript and every written file identical; repeated with a failing keyring to cover the `.env` template branch.
