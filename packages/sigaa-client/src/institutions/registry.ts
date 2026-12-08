/**
 * In-tree institution providers. Unknown keys never fall back silently.
 *
 * The reference discovers every module that defines PROFILE and NAVIGATOR;
 * ESM has no package scan, so providers are listed here, in the reference's
 * module-name order. Mirrors sigaa/institutions/registry.py.
 */
import { pyRepr, ValueError } from "../python.js";
import type { Institution } from "./base.js";
import * as ufcg from "./ufcg.js";
import * as ufg from "./ufg.js";
import * as ufpb from "./ufpb.js";

export const DEFAULT = "ufpb";

const MODULES = [ufcg, ufg, ufpb];

function discover(): ReadonlyMap<string, Institution> {
  const providers = new Map<string, Institution>();
  for (const module of MODULES) {
    const key = module.PROFILE.key;
    if (providers.has(key)) throw new ValueError(`institution ${pyRepr(key)} is defined twice`);
    providers.set(key, { profile: module.PROFILE, navigator: module.NAVIGATOR });
  }
  const fallback = providers.get(DEFAULT);
  if (fallback === undefined) throw new ValueError(`default institution ${pyRepr(DEFAULT)} is not registered`);
  // The default comes first wherever providers are listed.
  providers.delete(DEFAULT);
  return new Map([[DEFAULT, fallback], ...providers]);
}

const PROVIDERS = new Map(discover());

export function getInstitution(key?: string | null): Institution {
  const institution = PROVIDERS.get(key || DEFAULT);
  if (institution === undefined) throw new ValueError(`unknown institution: ${pyRepr(String(key))}`);
  return institution;
}

export function allInstitutions(): readonly Institution[] {
  return [...PROVIDERS.values()];
}

/**
 * Test-only: serve `institution` under `key` until the returned restore runs.
 *
 * The Python reference's tests swap `registry._PROVIDERS` entries to point a
 * provider at a loopback mock; this is the same hook without exposing the map.
 */
export function replaceInstitutionForTesting(key: string, institution: Institution): () => void {
  const previous = PROVIDERS.get(key);
  PROVIDERS.set(key, institution);
  return () => {
    if (previous === undefined) PROVIDERS.delete(key);
    else PROVIDERS.set(key, previous);
  };
}
