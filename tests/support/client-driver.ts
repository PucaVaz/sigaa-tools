import type { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { findClassmates, searchToDict } from "../../packages/sigaa-client/src/services/classmates.js";
import type { Turma } from "../../packages/core/src/domain/models.js";
import type { DriverArg, DriverCall } from "./python-client-driver.js";
import type { ProbeError, ProbeOutcome } from "./python-probe.js";

// The TypeScript twin of tests/support/client_driver.py: runs the same calls on
// a SigaaClient and encodes the outcomes the way the Python driver does.
// Python's keyword arguments become a trailing options object with camelCase
// keys, which is how the port spells keyword-only parameters.

function camelCase(name: string): string {
  return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/** `python_probe.encode` for the values the client returns. */
export function encodeResult(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return { $bytes: value.toString("base64") };
  if (Array.isArray(value)) return value.map(encodeResult);
  if (value instanceof Set) return [...value].map(encodeResult).sort();
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeResult(item)]));
  }
  return value === undefined ? null : value;
}

export function encodeError(error: unknown): ProbeOutcome {
  if (!(error instanceof Error)) throw error;
  const failure: ProbeError = {
    type: error.name,
    message: error.message,
    stage: (error as { stage?: string }).stage ?? null,
  };
  return { error: failure };
}

export async function runTypeScriptClient(client: SigaaClient, calls: DriverCall[]): Promise<ProbeOutcome[]> {
  const saved = new Map<string, unknown>();
  let turmas: Turma[] | null = null;

  async function decode(value: DriverArg | undefined): Promise<unknown> {
    if (Array.isArray(value)) {
      const items = [];
      for (const item of value) items.push(await decode(item));
      return items;
    }
    if (value === null || typeof value !== "object") return value;
    if ("$turma" in value) {
      turmas ??= await client.listTurmas();
      return turmas.find(turma => turma.id_turma === value.$turma);
    }
    if ("$saved" in value) return saved.get(value.$saved as string);
    const decoded: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) decoded[camelCase(key)] = await decode(item);
    return decoded;
  }

  async function invoke(call: DriverCall): Promise<unknown> {
    const args = (await decode(call.args ?? [])) as unknown[];
    if (call.kwargs !== undefined) args.push(await decode(call.kwargs));
    if (call.method === "find_classmates") {
      return searchToDict(await findClassmates(client, ...(args as [string])));
    }
    const method = (client as unknown as Record<string, (...values: unknown[]) => unknown>)[camelCase(call.method)];
    if (typeof method !== "function") throw new Error(`SigaaClient has no method ${camelCase(call.method)}`);
    return method.apply(client, args);
  }

  const outcomes: ProbeOutcome[] = [];
  for (const call of calls) {
    try {
      const result = await invoke(call);
      if (call.save !== undefined) saved.set(call.save, result);
      outcomes.push({ ok: encodeResult(result) });
    } catch (error) {
      outcomes.push(encodeError(error));
    }
  }
  return outcomes;
}
