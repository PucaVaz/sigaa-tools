/** Render a public compatibility summary without copying capture values. Mirrors sigaa/onboard/report.py. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { probe } from "./probe.js";

const UNRESOLVED: ReadonlySet<string> = new Set(["unrecognized", "nav_failed"]);

export function report(directory: string, root: string): [path: string, body: string] {
  const result = probe(directory);
  const key = result.institution;
  const lines = [
    `# ${key.toUpperCase()} compatibility`,
    "",
    `Capture date: ${result.captured_at === null ? "None" : String(result.captured_at)}`,
    `SIGAA version: ${result.versions.join(", ") || "not identified"}`,
    "",
    "| Feature | Sample | Status | Count | Variant |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const row of result.features) {
    const cells = [row.feature, row.sample, row.status, row.count, row.variant || "—"];
    lines.push(`| ${cells.map(String).join(" | ")} |`);
  }
  const path = join(root, "docs/institutions", `${key}.md`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.join("\n")}\n`);
  const unresolved = result.features.filter(row => UNRESOLVED.has(row.status)).length;
  const body = `Add ${key.toUpperCase()} institution support.\n\n`
    + `Compatibility report: docs/institutions/${key}.md. `
    + `The probe has ${unresolved} unrecognized or navigation-failed samples. `
    + "See the report for unsupported and uncaptured features.\n\n"
    + "Attach the tested commit and the actual onboard check result "
    + "before requesting review.";
  return [path, body];
}
