import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { ProbeOutcome } from "./python-probe.js";
import { referencePython } from "./reference-python.js";

// Runs the Python reference SigaaClient against a mock UFPB origin through
// tests/support/client_driver.py. The spawn is asynchronous on purpose: the
// mock server lives in this process and must keep answering while Python runs.

export type DriverArg =
  | string | number | boolean | null
  | DriverArg[]
  | { $turma: string }
  | { $saved: string }
  | { [key: string]: DriverArg };

export interface DriverCall {
  /** A SigaaClient method name (snake_case), or `find_classmates`. */
  method: string;
  args?: DriverArg[];
  kwargs?: Record<string, DriverArg>;
  /** Keep the raw result for later `{"$saved": name}` arguments. */
  save?: string;
}

const DRIVER_TIMEOUT_MS = 120_000;

export interface DriverCredentials {
  username: string;
  password: string;
}

/** Outcomes in call order, or null when no reference interpreter is configured. */
export async function runPythonClient(
  origin: string,
  credentials: DriverCredentials,
  calls: DriverCall[],
): Promise<ProbeOutcome[] | null> {
  const python = referencePython();
  if (python === null) return null;
  const home = mkdtempSync(join(tmpdir(), "sigaa-driver-"));
  try {
    const child = spawn(python, [resolve("tests/support/client_driver.py")], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        PYTHONPATH: [resolve("tests/support/python-mock-shim"), resolve(".")].join(":"),
        SIGAA_TEST_MOCK_ORIGIN: origin,
        SIGAA_USER: credentials.username,
        SIGAA_PASS: credentials.password,
        SIGAA_ALTCHA_BACKEND: "cpu",
        PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
        PYTHONIOENCODING: "utf-8",
        TZ: process.env.TZ ?? "America/Fortaleza",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.end(JSON.stringify(calls));
    const status = await new Promise<number | null>((done, fail) => {
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error("python client driver timed out"));
      }, DRIVER_TIMEOUT_MS);
      child.on("error", fail);
      child.on("close", code => {
        clearTimeout(timer);
        done(code);
      });
    });
    if (status !== 0) throw new Error(`python client driver failed (${status}): ${Buffer.concat(stderr).toString("utf8")}`);
    return JSON.parse(Buffer.concat(stdout).toString("utf8")) as ProbeOutcome[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
