/**
 * Terminal width used for CLI help wrapping: read from COLUMNS first,
 * then from a terminal stdout, else 80.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { terminalColumns } from "../../apps/cli/src/args.js";

const TERMINAL_COLUMNS = 117;

test("without a usable COLUMNS, a terminal stdout gives the width", () => {
  assert.equal(terminalColumns(undefined, TERMINAL_COLUMNS), TERMINAL_COLUMNS);
  assert.equal(terminalColumns("0", TERMINAL_COLUMNS), TERMINAL_COLUMNS);
  assert.equal(terminalColumns("abc", TERMINAL_COLUMNS), TERMINAL_COLUMNS);
  assert.equal(terminalColumns("60", TERMINAL_COLUMNS), 60);
});
