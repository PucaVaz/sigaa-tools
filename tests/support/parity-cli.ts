// Usage: node dist/tests/support/parity-cli.js <store.db>
// Compares the Python reference and the TypeScript build on disposable copies
// of <store.db>. The given file is only copied, never opened. Output names the
// cases and where they differ, never their content, so a personal store is safe.
import { existsSync } from "node:fs";
import { referencePython } from "./reference-python.js";
import { runParity } from "./parity.js";

async function main(): Promise<number> {
  const store = process.argv[2];
  const python = referencePython();
  if (!store || !existsSync(store)) {
    console.error("usage: parity-cli <existing store.db>");
    return 2;
  }
  if (!python) {
    console.error("set SIGAA_REFERENCE_PYTHON to an interpreter with the reference dependencies");
    return 2;
  }
  const { checked, mismatches } = await runParity({ python, store });
  for (const mismatch of mismatches) console.log(`DIFF ${mismatch.name}: ${mismatch.detail}`);
  console.log(`${checked - mismatches.length}/${checked} cases identical`);
  return mismatches.length ? 1 : 0;
}

main().then(code => { process.exitCode = code; });
