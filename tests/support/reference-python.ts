import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Parity tests run the Python reference from this checkout's sigaa/ package.
// The interpreter only supplies its dependencies (httpx, mcp, keyring).
const LEGACY_SIBLING_INTERPRETER = "../python-reference/.venv/bin/python";

/** Interpreter for the Python reference, or null when none is configured. */
export function referencePython(): string | null {
  const configured = process.env.SIGAA_REFERENCE_PYTHON;
  const candidate = resolve(configured || LEGACY_SIBLING_INTERPRETER);
  return existsSync(candidate) ? candidate : null;
}
