# Stage 2 TDD execution plan
Date: 2026-12-07 (user-local). Status: pending independent review.

Each row: write contract test, observe intended behavioral RED, minimally implement, verify GREEN and regression, record command and commit. Never use a missing import as RED.

| Group | Files / work | Acceptance |
|---|---|---|
| Foundation | package.json, lockfile, tsconfig.json, packages/core/src/domain and ports | isolated npm install, typecheck, build; dependency direction checked |
| Foundation | tests/mock-ufpb, tests/compatibility | deterministic HTML form fixture server; unexpected requests rejected; temporary state |
| Adapters | packages/storage-sqlite/src | real temporary SQLite copies, reference schema, duplicates and transactions |
| Adapters | packages/sigaa-client/src | institution gates, authenticated sessions, HTML parsing, explicit errors; reviewed offline fixture evidence |
| Adapters | packages/credentials/src | isolated configuration and credential handling; no real keyring in tests |
| Surfaces | packages/core/src/features | cached queries, sync stages, partial failures, watch and unread independent |
| Surfaces | apps/cli/src | subprocess tests for every command/flag, JSON and nonzero failures |
| Surfaces | packages/mcp/src, apps/mcp-local/src | real stdio client; catalog, schema and result compatibility; no hosted envelope |
| Verification | docs/migration, packaging configs | npm pack isolated smoke; Python release paths unchanged; coverage and gap ledger |

Run existing baseline with null keyring and isolated HOME/DB; use no live credentials. Test only mock network boundaries. Preserve Python files and avoid touching global config or installed executables. Review every matrix entry against reference tests; do not claim coverage based on tool count. Rollback is retaining the existing Python installation and original database, not reversing a destructive migration. No push, publish, merge, or deploy.

Critical failure modes: malformed and declared-empty pages, session expiry, navigation isolation, unauthorized/unsafe redirects and document paths, duplicate and partial sync, deterministic watch errors, input validation. Hardware acceleration is a separate pending compatibility item. No enrollment or academic writes during tests.

## First offline slice (only executable task currently specified)

Implement cached deadlines, no login or HTTP. Use Node >=24, TypeScript 5.9.3, @types/node 24.19.2, MCP SDK 1.32.2 and Zod 3.25.76 (locked npm dependencies). Root package is private and ESM.
- Create package.json, package-lock.json, tsconfig.json; scripts build = tsc, typecheck = tsc --noEmit, test = build then node --test compiled tests, lint = dependency-boundary test. Modify .gitignore only for node_modules.
- Create packages/core/src/domain/deadline.ts: Deadline with id string, id_turma/kind/title/date/detail nullable string. Create packages/core/src/ports/deadlines.ts: DeadlineReader.list(classCode?: string|null): Deadline[]. No environment or I/O dependencies.
- Create packages/storage-sqlite/src/deadlines.ts: SqliteDeadlineReader(path), list and close; DatabaseSync opens explicit existing path readOnly; no initialization, schema migration, default home path or write. Query class filter by id_turma OR code LIMIT 1; fallback raw id, empty filter means all. Select only six fields, ORDER BY date. Preserve nulls. Missing or malformed database fails with generic safe error at application boundary, not empty success. No user input becomes SQL syntax.
- Create packages/core/src/features/deadlines.ts: listDeadlines(reader, classCode) delegates to injected reader.
- Create apps/cli/src/main.ts: alternate executable sigaa-ts; only deadlines [--class VALUE] [--json], global --db PATH or explicit SIGAA_DB. Human output matches reference including empty message; JSON fields id,id_turma,kind,title,date,detail. Unknown flags/commands reject, usage exit 2; storage/capability failures exit 1. Portal capability permits default ufpb and ufg, rejects ufcg and unknown keys; no claim of live support.
- Create packages/mcp/src/deadlines.ts and apps/mcp-local/src/main.ts: alternate sigaa-mcp-ts, only sigaa_list_deadlines with nullable optional class_code; result text list with class_id instead of id_turma, no hosted wrapper. SDK stdio only, explicit SIGAA_DB, same portal gate; reject SIGAA_MODE other than local/empty. No unsupported tools advertised.
- Create tests/compatibility/deadlines.test.ts: synthetic real temporary SQLite with two classes and deadlines inserted out of date order, assert filter code/id/empty/missing and null fields, verify DB bytes unchanged; missing file rejected without creating it. Test dependency rules by scanning core imports for non-core imports. Create tests/integration/deadlines.test.ts: build then real CLI subprocess, JSON/invalid flag/missing DB/ufcg, real SDK client stdio list and call. Test data generated locally; no HTTP or keyring used.
- RED/GREEN: first storage tests against throw-only development scaffold (not committed); then CLI/MCP process tests against explicit unimplemented error entrypoints, not missing imports. Run npm ci --offline, npm run typecheck, npm run build, npm test; record observed failure and passing result in docs/migration/tdd-ledger.md. Commit foundation configuration/domain ports, then adapter, then surfaces; no production stubs in commits.
- Scope of future stages remains blocked on code-level plans and fixture audits, including Python initializer's additive column checks and legacy DELETE. This slice deliberately differs from Python on missing DB (does not create) and configuration discovery (explicit path only).

Readiness clarification: SIGAA_INSTITUTION defaults to ufpb; CLI --db takes precedence over SIGAA_DB. Compile to dist with rootDir "."; bins sigaa-ts -> dist/apps/cli/src/main.js, sigaa-mcp-ts -> dist/apps/mcp-local/src/main.js. MCP SDK returns one JSON-array text content block and no structuredContent; tool storage errors return isError true, invalid mode/capability/missing path refuse startup with nonzero exit. Schema allows absent/null/string class_code only. Verify missing and null input, wire serialization and hosted mode rejection.

Reference correction during execution: isolated Python SDK stdio probe using synthetic SQLite returned one text JSON object per row and structuredContent {result:[...]}, isError false. This observed local contract supersedes the earlier proposed single array text block. Tests assert semantic JSON and structured result.

## Second slice: cached news and materials
Implement explicit-path read-only news and materials list, same class resolution, reference ordering and filters, CLI JSON/text and MCP local result shapes. CLI news --mark-seen is a separately tested write operation; downloads remain unsupported. Create cached repository and core port, register tools using SDK schemas; process tests seed temporary SQLite and check filtering, unread, dates and result wire format. No network, credentials or challenge mechanisms.
