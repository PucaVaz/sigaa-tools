import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { referencePython } from "./reference-python.js";

// Runs sigaa.config functions through tests/support/settings_probe.py with a
// given environment and in-memory keyring, so the TypeScript settings port can
// be compared with the original. Never touches the real OS keyring: the probe
// replaces keyring.get_password and runs with the null backend underneath.

export type KeyringEntries = [service: string, account: string, secret: string][];

export interface SettingsScenario {
  env: Record<string, string>;
  /** null: every keyring read raises NoKeyringError. */
  keyring: KeyringEntries | null;
  call: string;
  kwargs?: Record<string, unknown>;
}

export type SettingsOutcome =
  | { ok: unknown; warnings: string[] }
  | { error: { type: string; message: string }; warnings: string[] };

const PROBE_TIMEOUT_MS = 60_000;

/** Outcomes in scenario order, or null when no reference interpreter is configured. */
export function probeSettings(home: string, scenarios: SettingsScenario[]): SettingsOutcome[] | null {
  const python = referencePython();
  if (python === null) return null;
  const result = spawnSync(python, [resolve("tests/support/settings_probe.py")], {
    input: JSON.stringify(scenarios),
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      PYTHONPATH: resolve("."),
      PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
      PYTHONIOENCODING: "utf-8",
    },
  });
  if (result.status !== 0) throw new Error(`settings probe failed (status ${result.status}): ${result.stderr}`);
  return JSON.parse(result.stdout) as SettingsOutcome[];
}
