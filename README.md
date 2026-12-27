# sigaa-tools

> [!IMPORTANT]
> This is an unofficial personal project and is not affiliated with, endorsed
> by, or supported by UFPB, SIGAA, or SIPAC. Use it responsibly, keep request rates low,
> and follow the rules that apply to your SIGAA account.
> See [Privacidade e segurança](docs/privacidade.mdx) for what is stored and what is never stored.

Friendly CLI and MCP server for **SIGAA UFPB** and **SIPAC** public process lookup. Fetch your classes, grades, deadlines, and curriculum all at once without opening the web portal.

## Quickstart

**Step 1:** Install [Node.js](https://nodejs.org/) 24 or later (once only):
```bash
brew install node
# or use your platform's installer, nvm, fnm, etc.
```

**Step 2:** Install sigaa:
```bash
npm install -g sigaa-tools
```

This installs two commands, `sigaa` (the CLI) and `sigaa-mcp` (the MCP server).

**Step 3:** Run the setup wizard:
```bash
sigaa init
```

That's it. The wizard prompts for your SIGAA credentials, stores them securely, syncs your data, and optionally sets up MCP for Claude Code or background polling.

## What you get

- **CLI**: `sigaa classes`, `sigaa news`, `sigaa grades`, `sigaa deadlines`, etc. Fast, offline-first queries from a local SQLite database.
- **MCP server**: Wire into Claude Code (or any MCP client) to let AI agents fetch your SIGAA data on demand.
- **SIPAC lookup**: `sigaa sipac process 23074.056437/2026-26` — look up public UFPB administrative processes without a browser.

## Common commands

```bash
sigaa sync                 # fetch & persist new news, deadlines, grades
sigaa sync --bodies        # also fetch full news article text
sigaa classes --schedule   # enrolled classes with decoded weekly schedule
sigaa news --class DSCO00022   # news for one class
sigaa news --unread --mark-seen
sigaa grades --semester 2025.1 # grades by semester
sigaa deadlines            # assessment/task due dates
sigaa ics --out sigaa.ics  # export classes + deadlines as calendar
sigaa curriculum           # live progress & required courses
sigaa cra --json           # official CRA as JSON
sigaa extensao             # extension participations + available declarations/certificates
sigaa selecao-extensao --search trilha   # extension actions open for selection
sigaa messages --unread    # Caixa Postal inbox: unread messages from teachers
sigaa messages show ID     # open one message (marks it read in SIGAA)
sigaa enviar-tarefa ID FILE   # preview a task submission; --confirm TOKEN uploads it
sigaa watch --once --json  # sync and report changes as JSON (see Notifications)
```

Store-backed commands (`classes`, `news`, `grades`, `deadlines`) are fast and offline. Network commands (`sync`, `watch`, `curriculum`, `cra`, `extensao`, `selecao-extensao`, `messages`, `enviar-tarefa`, downloads) need internet.

## SIPAC public process lookup

Use this feature to follow UFPB administrative processes without opening each SIPAC page manually. Look up one process by its complete number or find processes by an interested party name or identifier. Process details include the current status, subject, interested parties, public documents, routing movements, status changes, and attached files.

```bash
sigaa sipac process 23074.056437/2026-26
sigaa sipac process 23074.056437/2026-26 --json
sigaa sipac search --name "Fulano de Tal"
sigaa sipac search --identifier "12345678901" --page 2 --json
```

Example summary:

```text
23074.056437/2026-26  [ATIVO]
  ANÁLISE DE PROPOSTA DE RESOLUÇÃO SOBRE DISTRIBUIÇÃO DE ENCARGOS DIDÁTICOS
  Origin: CI - DIREÇÃO DE CENTRO (11.01.45.01)
  Opened: 12/06/2026 17:26
  Interested parties: 1 | Documents: 14 | Movements: 6
```

Agents can call `sipac_get_public_process` with `{"number": "23074.056437/2026-26"}`. To search, call `sipac_search_public_processes` with either `name` or `identifier`. Both interfaces use the same `schema_version: 1` contracts as the CLI JSON output. Public SIPAC commands do not authenticate, bypass restricted documents, change processes, or persist results. See the [SIPAC process guide](docs/sipac-processes.mdx) for fields, use cases, privacy guidance, and error handling.

Headless fallback: `export SIGAA_USER=... SIGAA_PASS=...`.
Optional `SIGAA_DB=/path/to/sigaa.db` to override the store location.
A sync reads each class through its own login, all at once (up to 7); `SIGAA_SYNC_SESSIONS=1` keeps it to a single login.

## MCP server (for code agents)

Run `sigaa init`; it can detect or create `.mcp.json` and add the `sigaa` MCP
server without manual absolute-path editing.

Tools: `sigaa_list_classes`, `sigaa_list_news`, `sigaa_get_news_body`,
`sigaa_get_schedule`, `sigaa_list_grades`, `sigaa_list_deadlines`,
`sigaa_get_curriculum`, `sigaa_get_cra`, `sigaa_list_extension_participations`,
`sigaa_search_extension_opportunities`, `sigaa_apply_extension_selection`,
`sigaa_find_classmate`, `sigaa_export_ics`,
`sipac_get_public_process`, `sipac_search_public_processes`,
`sigaa_download_historico`,
`sigaa_download_declaracao_vinculo`, `sigaa_download_atestado_matricula`,
`sigaa_sync`, `sigaa_list_messages`, `sigaa_get_message`, `sigaa_submit_tarefa`.
Store-backed reads are offline; sync, live lookups, downloads and task submission
touch the network.

`sigaa_list_messages(unread_only=false)` lists the SIGAA Caixa Postal inbox (id,
subject, sender, date, unread flag) and marks nothing. `sigaa_get_message(message_id)`
returns one message's full subject, sender, unit, date and body; opening an unread
message marks it read in SIGAA, as the portal does. Nothing sends, replies to or
deletes a message. UFPB only.

`sigaa_submit_tarefa(deadline_id, file_path, confirm=false, confirmation_token=null)`
uploads a file as the student's answer to a task (tarefa); it writes to SIGAA.
Without `confirm` it only previews: it opens the task page, checks the upload
form and returns the task, the file's real path, size and sha256, and a
`confirmation_token` bound to that task and file content. Confirming requires
that token. `file_path` must be an absolute path to a regular, non-empty file of
at most 20 MiB; symbolic links, hidden files and directories and the SIGAA store
are refused. `status` is `submitted` only when SIGAA explicitly acknowledges the
upload; otherwise it is `unknown` (the file may have been stored), and the
upload is never retried: check the task in SIGAA before submitting again. The
tool is withheld in hosted mode because it reads a file from the server's disk.
UFPB only; the CLI equivalent is `sigaa enviar-tarefa`.

`sipac_get_public_process(number)` returns the public process metadata exposed
by UFPB: general data, interested parties, documents and public download links,
movements, status changes, and attached files. It shares schema version 1 with
`sigaa sipac process --json` and does not require credentials.

`sipac_search_public_processes(name?, identifier?, page=1)` finds public
processes by one interested-party field. Pass exactly one of `name` or
`identifier`. Each response contains at most the 15 results exposed by one
portal page. Results are not retained after the request finishes.
Identifiers such as CPF, registration number, and CNPJ are personal data. Query
them only for a legitimate purpose and avoid copying them into logs.

`sigaa_get_curriculum` is networked and uses the same normalized contract and
filters as `sigaa curriculum`: `status`, `required_only`, `period`,
`include_requirements`, and `include_cra`. Its default `current` view contains
enrolled components plus required pending ones. Pending optional components are
choices toward the remaining optional workload, not courses that must all be
completed. `sigaa_get_cra` is also networked and reads the official CRA from the
academic transcript; a new student may receive `source: "unavailable"` until
SIGAA reports one. Neither response exposes SIGAA's internal student id.

`sigaa_list_extension_participations` is networked and read-only. It returns the
same contract as `sigaa extensao --json`: every extension participation (team
member, audience, extension student) with `declaration_available` and
`certificate_available` flags that mirror the icons SIGAA shows right now. It
never issues or downloads a document, so it stays available in hosted mode. See
[docs/extensao.mdx](docs/extensao.mdx).

`sigaa_search_extension_opportunities(query, year?)` searches the extension
actions open for student selection and returns each `opportunity_id`.
`sigaa_apply_extension_selection(opportunity_id, qualifications, lattes_url?,
year?, confirm=false)` is the one tool that **writes to SIGAA**: with
`confirm=true` it presses "Registrar-se como Interessado" and the coordinator
reads the qualifications text. Without `confirm` it only previews the action.
`status` is `registered` only when SIGAA itself reports success. Same contract
as `sigaa selecao-extensao`.

Every download tool accepts a safe filename (not an arbitrary path), never
overwrites, and writes under the app's private `downloads` directory. This
covers the three academic documents plus `sigaa_download_material` and
`sigaa_download_tarefa_anexo`; on those two the parameter is named `filename`
and no longer accepts a path. Filenames SIGAA supplies in `Content-Disposition`
are sanitized rather than trusted. Set
`SIGAA_DOWNLOAD_DIR` on the MCP server to choose another directory. A successful
call returns both structured metadata (filename, MIME type, and size) and
an opaque MCP `ResourceLink`. Clients that support resource links can present the
document as an attachment or download; opening it reads the saved file through
MCP without putting its bytes in the original tool response. The resource link is
valid for the current server session, while the local file remains on disk. HTML
certificates are exposed as download-only binary resources so an MCP client does
not execute the report's active SIGAA markup inline.

### Tool surface: `SIGAA_MODE`

`SIGAA_MODE` picks which tools the MCP server exposes. It defaults to `local`,
which exposes all 32 tools — **nothing is ever removed from a local or
self-hosted install**.

`SIGAA_MODE=hosted` is for a shared, multi-tenant deployment. It withholds the
five tools that write files to the server's disk, and the one that reads a file
from it:

| Withheld in hosted | Why |
| --- | --- |
| `sigaa_download_material` | Unbounded file writes; a class can hold hundreds of MB |
| `sigaa_download_tarefa_anexo` | Same |
| `sigaa_download_historico` | Needs a per-tenant download directory, which does not exist yet |
| `sigaa_download_declaracao_vinculo` | Same |
| `sigaa_download_atestado_matricula` | Same |
| `sigaa_submit_tarefa` | Uploads a file named by path from the server's disk, which could be another tenant's store or the server's configuration |

Everything else stays, including `sigaa_sync` — without it a tenant's store is
empty and every store-backed tool returns nothing. Its writes are confined to
`SIGAA_DB`. Enrollment selection and confirmation are deliberately CLI-only;
the MCP tools that write to SIGAA (`sigaa_apply_extension_selection` and, in
local mode only, `sigaa_submit_tarefa`) do nothing until called with an
explicit confirmation.

The mode is applied when `sigaa-mcp` starts. Withheld tools are never
registered, so they are uncallable rather than merely hidden. An unrecognized
`SIGAA_MODE` raises at startup instead of falling back to `local`.

A hosted deployment must also set `SIGAA_DB` and `SIGAA_DOWNLOAD_DIR` per
tenant. Restoring the three academic-document tools in hosted mode depends on
that isolation existing first.

### Embedding: one server, many students

A server that serves several students from one process can register the same
tools and run each call for one student, without ever holding a password.
This is a library API, not a CLI or MCP feature; the HTTP server and its auth
are up to the embedder.

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SigaaClient } from "sigaa-tools/dist/packages/sigaa-client/src/client.js";
import { registerSigaaTools } from "sigaa-tools/dist/packages/mcp/src/live-tools.js";
import { nodeMcpContext } from "sigaa-tools/dist/packages/mcp/src/node-context.js";
import { runAsTenant, Tenant } from "sigaa-tools/dist/packages/mcp/src/tenancy.js";

// Once, when the student signs in: log in and keep only the session cookie.
const login = new SigaaClient(username, password, { institution: "ufpb" });
const sessionCookie = await login.exportSessionCookie(); // a live credential: store it encrypted
login.close();

const server = new McpServer({ name: "sigaa", version: "1" });
registerSigaaTools(server, nodeMcpContext(process.env, process.platform), "hosted");

// Per request, where the caller's identity is known:
const tenant = new Tenant({ username, institution: "ufpb", dbPath: `/srv/sigaa/${id}.db`, sessionCookie });
await runAsTenant(tenant, () => transport.handleRequest(req, res));
```

- `exportSessionCookie()` returns the cookies SIGAA itself receives
  (`JSESSIONID` and `sigscookie` at UFPB), one per name; cookies of other hosts
  are left out. Export again after use: SIGAA may rotate a cookie mid-session.
- `SigaaClient.fromSessionCookie(username, cookieHeader, { institution })`
  never holds or asks for a password. When SIGAA expires the session, every
  call fails with `LoginRejectedError` ("SIGAA session expired; sign in
  again"), and the student has to sign in again.
- Inside `runAsTenant`, every tool reads and writes the tenant's own store
  (`sigaa_sync` included) and calls SIGAA on the tenant's cookie; the server's
  keyring, environment and `SIGAA_DB` are never read. Outside a scope the
  server behaves exactly as `sigaa-mcp` does. The five disk-writing tools
  refuse a tenant even in local mode.
- The cookie never appears in `String(tenant)`, `JSON.stringify`,
  `util.inspect`, errors or tool results.

## Scheduled polling

Run `sigaa init`; it can write the launchd plist on macOS or print the cron
entry for other operating systems.

## Notifications

`sigaa watch` is the integration point for cron, systemd, and chat bridges. It
syncs, then prints what changed since its previous run as JSON events; no LLM is
involved in deciding whether something changed.

```bash
sigaa login                                          # password + account into the OS keyring
sigaa sync --bodies --json                           # expect "ok": true
sigaa watch --once --baseline --json                 # optional: skip what is already stored
sigaa watch --once --bodies --json --fail-on-error   # schedule this
```

- stdout carries only JSON; human messages go to stderr.
- A run with nothing new reports `"status": "no_changes"`.
- A failed run reports `"status": "failed"` plus `error` events tagged with a
  `stage` (`auth`, `network`, `parse`, `sync`) and, with `--fail-on-error`,
  exits 1. A failure is never reported as `no_changes`.
- A class page whose news panel cannot be read is a `parse` error, not an empty class.
- Unchanged state prints identical bytes, so hash-based monitors are safe.

`--jsonl` prints one event per line (for `--interval 30m` loops). Event schema
and a consumer example: [docs/notificacoes.mdx](docs/notificacoes.mdx).

## Credentials

Keyring-first, env-second. Never commit credentials, cookies, downloaded live HTML, SQLite databases, exported PDFs, or `.env` files.

`sigaa init` stores your SIGAA password securely in your OS keyring and verifies the login. Public SIPAC queries do not need credentials.

The keyring is the macOS Keychain (through `/usr/bin/security`) or, on Linux, the
Secret Service (through `secret-tool`, from `libsecret-tools` or your distro's
equivalent). On Windows there is no keyring backend yet: use the environment
variables below.

After `sigaa login`, no environment variables are needed. For headless
environments without a keyring: `export SIGAA_USER=username SIGAA_PASS=password`
(plaintext password files are not recommended). Optional: `SIGAA_DB=/path/to/sigaa.db` to override the store location.

**UFPB's login captcha is answered automatically.** Its logon form carries an
ALTCHA proof-of-work captcha: the tool fetches the challenge, solves it (a few
hundred hash runs, under a second) and posts it with your credentials, so the
usual keyring password flow works unattended. If UFPB ever hardens the captcha
beyond what the tool can answer, `sync` and `watch` fail at stage `auth`; if it
replaces the captcha or the login page changes shape, they fail at stage
`parse`. Either way the password is never posted on a guess.

The npm package solves it on the CPU. Optional GPU backends exist as native
addons that you build from a checkout of this repository: `npm run build:metal`
on an Apple-silicon Mac (needs the Xcode Command Line Tools), or
`npm run build:cuda` on Linux with an NVIDIA GPU (needs a C++ compiler; at run
time it loads the NVIDIA driver and NVRTC libraries). Each is self-checked against the CPU solver on first use,
and any problem falls back to CPU silently. Force a backend with
`SIGAA_ALTCHA_BACKEND=cpu|metal|cuda|auto` (default `auto`, which tries Metal,
then CUDA, then CPU). The GPU is only used for this tool's own logins, one solve
per login.

## Advanced manual configuration

Usually you should run `sigaa init`. The examples below are for manual setups,
debugging, or custom automation.

### Manual MCP

Run with `sigaa-mcp` (stdio). Wire into Claude Code via `.mcp.json`:

```json
{
  "mcpServers": {
    "sigaa": {
      "command": "npx",
      "args": ["-y", "--package", "sigaa-tools", "sigaa-mcp"]
    }
  }
}
```

This form carries no machine-specific path, so the file stays valid when
committed and shared with your team. `sigaa init` writes it for you. The server
reads the active account from your keyring; add
`"env": { "SIGAA_USER": "your_user" }` only if keyring is unavailable.

On Linux, keyring access requires the desktop session's D-Bus service. If the
launcher omits `DBUS_SESSION_BUS_ADDRESS`, the program looks for a user-owned
socket at `$XDG_RUNTIME_DIR/bus`, then `/run/user/<current UID>/bus`, before
initializing keyring. An explicitly configured address is never replaced.
This does not unlock a locked keyring or bypass sandbox permissions. Keyring
access errors are reported on stderr with the exception type, without secret
values; restart an already running MCP server after updating the package.

### Manual scheduled polling

**macOS (launchd)** - sync every 30 min. Save as
`~/Library/LaunchAgents/ai.sigaa.sync.plist` then
`launchctl load` it:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>ai.sigaa.sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/opt/homebrew/bin/sigaa</string>
    <string>sync</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>SIGAA_USER</key><string>your_user</string></dict>
  <key>StartInterval</key><integer>1800</integer>
</dict></plist>
```

launchd does not search your `PATH` and does not expand `~`, so both `node` and
`sigaa` are spelled out in full. Run `which node` and `which sigaa` to get yours;
with nvm or fnm they change when you switch Node versions. `sigaa init` writes
this file with the right paths.

**Linux (cron)**: `*/30 * * * * /usr/bin/node /usr/local/bin/sigaa watch --once --bodies --jsonl --fail-on-error`
(use the paths from `which node` and `which sigaa`; cron's `PATH` usually has neither).
Account and password come from `sigaa login`; set `SIGAA_USER`/`SIGAA_PASS` only where no keyring is reachable.

## Architecture

```
apps/
  cli/              `sigaa` command line
  mcp-local/        `sigaa-mcp` stdio server
packages/
  core/             domain models, capabilities, slot-time table, features
  credentials/      settings and OS keyring access
  sigaa-client/     HTTP session, login (ALTCHA), institutions, parsers, SIPAC, sync
  storage-sqlite/   SQLite store + repository (node:sqlite)
  mcp/              MCP tool definitions, validation and dispatch
```

Adding a feature (materials, attendance) = a parser + client method and a
CLI/MCP surface, plus store columns when it is persisted. HTML changes touch
only `parsers/`. Implemented so far: classes, news (+bodies), grades, deadlines,
curriculum progress, official CRA, academic documents, extension
participations, and ICS export.
Public SIPAC administrative-process consultation is also available live.

The ICS exporter turns store data into a calendar file.

## Schedule decoding

`6M2345` → Fri (day 6) morning slots 2–5. Days 2=Mon..7=Sat, shift M/T/N.
Clock times in the institution slot-time table are an **unconfirmed** default —
verify against a turma's "Plano de Curso" before using them for calendar export.

## Tests

```bash
npm test      # offline: parsers on fixtures, client against a local mock SIGAA
npm run lint && npm run typecheck
```

## Contributing

Interested in hacking on sigaa-tools? See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and release instructions.

## Security

Single-user, local-first tool. Credentials are read from the keyring first and
environment variables second. The SQLite db is local and may contain student
data copied from SIGAA. `.gitignore` excludes `*.db`, `.env`, and live HTML
dumps, but review generated files before sharing logs, issues, or screenshots.
The SIPAC process feature is read-only and public; it does not send stored
credentials, but its responses can contain names and identifiers already shown
by the public portal, so handle exported JSON responsibly.

## License

MIT. See [LICENSE](LICENSE).
