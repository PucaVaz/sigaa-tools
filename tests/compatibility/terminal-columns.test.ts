/**
 * The width argparse wraps help to: shutil.get_terminal_size().columns, read
 * from COLUMNS first, then from a terminal stdout, else 80.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";

import { terminalColumns } from "../../apps/cli/src/args.js";
import { referencePython } from "../support/reference-python.js";

const TERMINAL_COLUMNS = 117;
const COLUMNS_VALUES = ["100", " 72 ", "1_20", "+90", "0", "-5", "abc", "", "4.5"];

test("COLUMNS is read like shutil.get_terminal_size with stdout not a terminal", t => {
  const python = referencePython();
  if (!python) { t.skip("SIGAA_REFERENCE_PYTHON not configured"); return; }
  for (const columns of [...COLUMNS_VALUES, undefined]) {
    const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
    if (columns !== undefined) env.COLUMNS = columns;
    const reference: SpawnSyncReturns<string> = spawnSync(python, ["-c", "import shutil; print(shutil.get_terminal_size().columns)"], { env, encoding: "utf8" });
    assert.equal(terminalColumns(columns, undefined), Number(reference.stdout.trim()), `COLUMNS=${JSON.stringify(columns)}`);
  }
});

test("without a usable COLUMNS, a terminal stdout gives the width", () => {
  assert.equal(terminalColumns(undefined, TERMINAL_COLUMNS), TERMINAL_COLUMNS);
  assert.equal(terminalColumns("0", TERMINAL_COLUMNS), TERMINAL_COLUMNS);
  assert.equal(terminalColumns("abc", TERMINAL_COLUMNS), TERMINAL_COLUMNS);
  assert.equal(terminalColumns("60", TERMINAL_COLUMNS), 60);
});
