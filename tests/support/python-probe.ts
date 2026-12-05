import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { referencePython } from "./reference-python.js";

// Runs Python reference functions through tests/support/python_probe.py so a
// TypeScript port can be compared with the original on the same inputs. One
// interpreter per batch: spawning per case would dominate the test time.

export type ProbeArg =
  | string | number | boolean | null
  | ProbeArg[]
  | { $fixture: string }
  | { $model: string; fields: Record<string, ProbeArg> }
  | { $date: string }
  | { [key: string]: ProbeArg };

export interface ProbeCall {
  /** `module:function`, e.g. `sigaa.parsers.news:parse_news`. */
  call: string;
  args?: ProbeArg[];
  kwargs?: Record<string, ProbeArg>;
}

export interface ProbeError {
  type: string;
  message: string;
  stage: string | null;
  feature?: string;
  fingerprint?: unknown;
}

export type ProbeOutcome = { ok: unknown } | { error: ProbeError };

const PROBE_TIMEOUT_MS = 120_000;

export function fixture(name: string): { $fixture: string } {
  return { $fixture: name };
}

/** Outcomes in call order, or null when no reference interpreter is configured. */
export function probePython(calls: ProbeCall[]): ProbeOutcome[] | null {
  const python = referencePython();
  if (python === null) return null;
  const home = mkdtempSync(join(tmpdir(), "sigaa-probe-"));
  try {
    const result = spawnSync(python, [resolve("tests/support/python_probe.py")], {
      input: JSON.stringify(calls),
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        PYTHONPATH: resolve("."),
        PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
        PYTHONIOENCODING: "utf-8",
        TZ: process.env.TZ ?? "America/Fortaleza",
      },
    });
    if (result.status !== 0) throw new Error(`python probe failed (${result.status}): ${result.stderr}`);
    return JSON.parse(result.stdout) as ProbeOutcome[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Run a TypeScript port the way the probe reports a Python call. */
export function outcomeOf(run: () => unknown): ProbeOutcome {
  try {
    return { ok: JSON.parse(JSON.stringify(run() ?? null)) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const failure: ProbeError = {
      type: error.name,
      message: error.message,
      stage: (error as { stage?: string }).stage ?? null,
    };
    const extra = error as { feature?: string; fingerprint?: unknown };
    if (extra.feature !== undefined) failure.feature = extra.feature;
    if (extra.fingerprint !== undefined) failure.fingerprint = extra.fingerprint;
    return { error: failure };
  }
}
