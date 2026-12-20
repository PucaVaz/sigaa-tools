import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import { outcomeOf, type ProbeCall, type ProbeOutcome, probePython } from "./python-probe.js";

// Parser parity: each case runs a Python reference function and its
// TypeScript port on the same input and requires identical outcomes, results
// and raised errors alike (class name, message, stage, feature, fingerprint).

export interface ParityCase {
  name: string;
  python: ProbeCall;
  typescript: () => unknown;
}

export function readFixture(name: string): string {
  return readFileSync(resolve("tests/fixtures", name), "utf8");
}

/** Compare every case against one Python batch; skips when no reference is configured. */
export function assertParity(t: TestContext, cases: ParityCase[]): void {
  const reference = probePython(cases.map(c => c.python));
  if (reference === null) {
    t.skip("SIGAA_REFERENCE_PYTHON is not configured");
    return;
  }
  const mismatches: string[] = [];
  cases.forEach((parityCase, index) => {
    const ours: ProbeOutcome = outcomeOf(parityCase.typescript);
    try {
      assert.deepStrictEqual(ours, reference[index]);
    } catch (error) {
      mismatches.push(`${parityCase.name}: ${(error as Error).message}`);
    }
  });
  assert.deepStrictEqual(mismatches, [], `${mismatches.length}/${cases.length} cases differ from Python`);
}
