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
