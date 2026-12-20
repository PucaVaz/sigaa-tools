/**
 * `--help`, `-h` on every command and sub-command, the no-command help and
 * argparse usage errors: byte-identical to the Python reference at several
 * terminal widths, with the same exit status.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openStore } from "../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { referencePython } from "../support/reference-python.js";
import { HELP_CLI_CASES, runParity } from "../support/parity.js";

// Help cases are independent one-shot processes; running several at a time
// keeps the suite's wall time close to what it was before they existed.
const HELP_CASE_CONCURRENCY = 8;

test("help and usage errors are byte-identical to argparse", async t => {
  const python = referencePython();
  if (!python) { t.skip("SIGAA_REFERENCE_PYTHON not configured"); return; }
  const dir = mkdtempSync(join(tmpdir(), "sigaa-help-"));
  try {
    const store = join(dir, "empty.db");
    new SqliteRepository(openStore(store)).close();
    const { checked, mismatches } = await runParity({
      python, store, cliCases: HELP_CLI_CASES, mcpCases: [], concurrency: HELP_CASE_CONCURRENCY,
    });
    assert.deepEqual(mismatches, [], `${mismatches.length}/${checked} cases differ`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
