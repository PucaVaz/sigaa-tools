import { randomBytes } from "node:crypto";
import { FailKeyring } from "../../packages/credentials/src/keyring.js";
import type { KeyringBackend } from "../../packages/credentials/src/keyring.js";
import type { ConfigContext, CredentialProfile } from "../../packages/credentials/src/settings.js";
export type KeyringEntries = readonly (readonly [service: string, account: string, secret: string])[];

// Keyring service names and auth modes copied from sigaa/institutions/*.py.
export const PROFILES: readonly CredentialProfile[] = [
  { key: "ufpb", label: "UFPB", keyringService: "sigaa-ufpb", authMode: "password", sessionCookieNames: new Set(["JSESSIONID"]), provisional: false },
  { key: "ufcg", label: "UFCG (provisional)", keyringService: "sigaa-ufcg", authMode: "password", sessionCookieNames: new Set(), provisional: true },
  { key: "ufg", label: "UFG (provisional)", keyringService: "sigaa-ufg", authMode: "session", sessionCookieNames: new Set(), provisional: true },
];

export const UFPB_SERVICE = "sigaa-ufpb";
export const TEST_USERNAME = "aluno.teste";

export function generatedSecret(): string {
  return randomBytes(16).toString("base64url");
}

export function lookupProfile(key: string): CredentialProfile {
  const profile = PROFILES.find(candidate => candidate.key === key);
  if (!profile) throw new Error(`unknown institution: '${key}'`);
  return profile;
}

/** In-memory keyring, like conftest's clean_credentials store. */
export class MemoryKeyring implements KeyringBackend {
  readonly entries = new Map<string, string>();

  constructor(entries: KeyringEntries = []) {
    for (const [service, account, secret] of entries) this.entries.set(MemoryKeyring.id(service, account), secret);
  }

  static id(service: string, account: string): string {
    return JSON.stringify([service, account]);
  }

  getPassword(service: string, account: string): string | null {
    return this.entries.get(MemoryKeyring.id(service, account)) ?? null;
  }

  setPassword(service: string, account: string, password: string): void {
    this.entries.set(MemoryKeyring.id(service, account), password);
  }

  deletePassword(service: string, account: string): void {
    this.entries.delete(MemoryKeyring.id(service, account));
  }
}

export interface TestContext extends ConfigContext {
  warnings: string[];
}

/** A context on macOS (no session bus discovery) with the given environment and keyring. */
export function testContext(env: Record<string, string>, entries: KeyringEntries | null, home: string): TestContext {
  const warnings: string[] = [];
  return {
    env: { ...env },
    platform: "darwin",
    keyring: entries === null ? new FailKeyring() : new MemoryKeyring(entries),
    home,
    institutions: lookupProfile,
    warn: message => warnings.push(message),
    warnings,
  };
}
