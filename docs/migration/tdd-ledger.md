# RED/GREEN ledger
2026-12-07, local user date.
- Cached deadline repository: npm run build && node --test dist/tests/compatibility/deadlines.test.js — RED: 1 failed, implemented interface threw "not implemented" for the actual fixture query (compilation succeeded). GREEN: npm test, 2 passed (including boundary check); typecheck passed. Real temp database and byte equality; not a production database migration.
- CLI/MCP subprocesses: npm run build && node --test dist/tests/integration/deadlines.test.js — RED: 2 failed, CLI exited 1 instead of 0 and MCP connection closed before initialization (explicit unimplemented entrypoint). Reference Python stdio probe corrected wire proposal; updated tests reran RED (2 failures). GREEN: npm test, 4 passed, 0 failed. This is one tool/command only.
