/**
 * Point the TypeScript CLI at a scratch keyring file (tests only).
 *
 * Load with `node --import ./dist/tests/support/file-keyring.js ...`. With
 * `SIGAA_TEST_KEYRING_FILE` set, every keyring read and write goes to that
 * JSON file (`[[service, account, secret], ...]`), the same file and format
 * tests/support/file_keyring.py gives the Python reference.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { replaceKeyringForTesting } from "../../packages/credentials/src/keyring.js";
import type { KeyringBackend } from "../../packages/credentials/src/keyring.js";

export const KEYRING_FILE_ENV = "SIGAA_TEST_KEYRING_FILE";

export type KeyringEntry = [service: string, account: string, secret: string];

export function readKeyringFile(path: string): KeyringEntry[] {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as KeyringEntry[]) : [];
}

export class FileKeyring implements KeyringBackend {
  constructor(private readonly path: string) {}

  getPassword(service: string, account: string): string | null {
    return readKeyringFile(this.path).find(([s, a]) => s === service && a === account)?.[2] ?? null;
  }

  setPassword(service: string, account: string, password: string): void {
    const entries = readKeyringFile(this.path);
    const existing = entries.find(([s, a]) => s === service && a === account);
    if (existing) existing[2] = password;
    else entries.push([service, account, password]);
    writeFileSync(this.path, JSON.stringify(entries));
  }

  deletePassword(service: string, account: string): void {
    writeFileSync(this.path, JSON.stringify(readKeyringFile(this.path).filter(([s, a]) => s !== service || a !== account)));
  }
}

const configuredFile = process.env[KEYRING_FILE_ENV];
if (configuredFile) replaceKeyringForTesting(new FileKeyring(configuredFile));
