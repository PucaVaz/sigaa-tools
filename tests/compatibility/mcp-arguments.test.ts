import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { validateArguments } from "../../packages/mcp/src/arguments.js";
import type { ToolArgs, ToolParam, ToolSpec } from "../../packages/mcp/src/tool-registry.js";
import { referencePython } from "../support/reference-python.js";

test("MCP argument values and errors match the reference's Pydantic models", t => {
  const python = referencePython();
  if (!python) { t.skip("SIGAA_REFERENCE_PYTHON not configured"); return; }
  const inputs = [null, true, false, 0, 1, 2, -1, 0.5, "", "true", "False", "NO", "y", "off", " true ",
    "2", "2.00", " 2 ", "1_000", "1__0", "1.0_0", "1e2", "+0", "-0", "１２", [], [1], {}, { a: 1 },
    "x".repeat(100), "😀".repeat(60)];
  const cases: Array<{ params: ToolParam[]; args: ToolArgs }> = [];
  for (const type of ["string", "boolean", "integer"] as const) {
    for (const nullable of [false, true]) {
      for (const value of inputs) cases.push({ params: [{ name: "value", type, nullable }], args: { value } });
    }
  }
  cases.push(
    { params: [{ name: "value", type: "string", enum: ["one", "two", "three"] }], args: { value: "wrong" } },
    { params: [{ name: "value", type: "string" }], args: { ignored: true } },
    { params: [{ name: "value", type: "boolean", default: false }], args: { ignored: true } },
  );
  const run = spawnSync(python, ["-c", `
import json, sys
from typing import Literal
from pydantic import create_model
results = []
for case in json.load(sys.stdin):
    fields = {}
    for p in case['params']:
        annotation = {'string': str, 'boolean': bool, 'integer': int}[p['type']]
        if 'enum' in p: annotation = Literal[tuple(p['enum'])]
        if p.get('nullable'): annotation = annotation | None
        fields[p['name']] = (annotation, p.get('default', ...))
    model = create_model('probeArguments', **fields)
    try: results.append({'value': model.model_validate(case['args']).model_dump()})
    except Exception as error: results.append({'error': str(error)})
print(json.dumps(results))
  `], { input: JSON.stringify(cases), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const expected = JSON.parse(run.stdout);
  const mismatches: unknown[] = [];
  cases.forEach((item, index) => {
    const spec: ToolSpec = { name: "probe", description: "", params: item.params, output: "none", run: () => ({ content: [], isError: false }) };
    let actual;
    try { actual = { value: validateArguments(spec, item.args) }; }
    catch (error) { actual = { error: (error as Error).message }; }
    try { assert.deepEqual(actual, expected[index]); }
    catch { mismatches.push({ ...item, actual, expected: expected[index] }); }
  });
  assert.deepEqual(mismatches, []);
});
