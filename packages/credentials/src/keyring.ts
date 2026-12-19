import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";

/**
 * OS keyring access that reads and writes the same entries as the Python
 * `keyring` library, so the Python and TypeScript tools share one login.
 *
 * macOS: generic password items (service = keyring service, account = user
 * name), through the `security` tool. Linux: Secret Service items carrying
 * python-keyring's `username`/`service`/`application` attributes, through
 * `secret-tool`. Secrets travel to child processes on stdin, never in argv,
 * and never appear in an error message.
 */

export type Env = Record<string, string | undefined>;

export interface RunOptions {
  input?: string;
  env?: Env;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** The command does not exist on this machine. */
  missing: boolean;
}

export type CommandRunner = (command: string, args: readonly string[], options: RunOptions) => CommandResult;

export interface KeyringBackend {
  getPassword(service: string, account: string): string | null;
  setPassword(service: string, account: string, password: string): void;
  deletePassword(service: string, account: string): void;
}

export const KEYRING_BACKEND_ENV = "PYTHON_KEYRING_BACKEND";
export const NULL_BACKEND = "keyring.backends.null.Keyring";
export const FAIL_BACKEND = "keyring.backends.fail.Keyring";
export const MACOS_BACKEND = "keyring.backends.macOS.Keyring";
export const SECRET_SERVICE_BACKEND = "keyring.backends.SecretService.Keyring";

// Absolute, so a directory planted early in PATH cannot receive the secret.
export const SECURITY_COMMAND = "/usr/bin/security";
export const SECRET_TOOL_COMMAND = "secret-tool";

// python-keyring's SecretService backend tags the items it writes with this.
const SECRET_SERVICE_APPLICATION = "Python keyring library";

// `security` exits with the low byte of the Security framework OSStatus.
const SECURITY_ITEM_NOT_FOUND = 44; // errSecItemNotFound (-25300)
const SECURITY_USER_DENIED = 128; // -128, what python-keyring calls KeychainDenied
// `security -i` reads one command per line into a fixed buffer (4096 bytes,
// measured); longer lines are cut, so they are refused before running.
const SECURITY_MAX_COMMAND_BYTES = 4000;

const NO_KEYRING_MESSAGE =
  "No recommended backend was available. Install a recommended 3rd party backend package; " +
  "or, install the keyrings.alt package if you want to use the non-recommended backends. " +
  "See https://pypi.org/project/keyring for details.";

// Class names match python-keyring's, since callers log the error type.
export class KeyringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class NoKeyringError extends KeyringError {}
export class KeyringLocked extends KeyringError {}
export class PasswordSetError extends KeyringError {}
export class PasswordDeleteError extends KeyringError {}

/** Keyring that returns null on every operation. */
export class NullKeyring implements KeyringBackend {
  getPassword(): string | null {
    return null;
  }

  setPassword(): void {}

  deletePassword(): void {}
}

/** Keyring that raises on every operation, like python-keyring with no viable backend. */
export class FailKeyring implements KeyringBackend {
  getPassword(): string | null {
    throw new NoKeyringError(NO_KEYRING_MESSAGE);
  }

  setPassword(): void {
    throw new NoKeyringError(NO_KEYRING_MESSAGE);
  }

  deletePassword(): void {
    throw new NoKeyringError(NO_KEYRING_MESSAGE);
  }
}

/** A backend named in PYTHON_KEYRING_BACKEND that cannot load: every operation raises. */
class UnavailableKeyring implements KeyringBackend {
  constructor(private readonly name: string) {}

  getPassword(): string | null {
    throw this.error();
  }

  setPassword(): void {
    throw this.error();
  }

  deletePassword(): void {
    throw this.error();
  }

  private error(): KeyringError {
    return new KeyringError(`cannot load keyring backend ${JSON.stringify(this.name)}`);
  }
}

function securityFailure(result: CommandResult, prefix: string, fallback: new (message: string) => KeyringError): KeyringError {
  if (result.status === SECURITY_USER_DENIED) return new KeyringLocked(`${prefix}: Keychain Access Denied`);
  if (result.missing) return new fallback(`${prefix}: ${SECURITY_COMMAND} not found`);
  return new fallback(`${prefix}: security exited with status ${result.status}`);
}

/** `security -i` argument: double quotes, with backslash escaping `\` and `"`. */
function securityQuote(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

export class MacOSKeyring implements KeyringBackend {
  constructor(private readonly runner: CommandRunner) {}

  getPassword(service: string, account: string): string | null {
    const result = this.runner(SECURITY_COMMAND, ["find-generic-password", "-s", service, "-a", account, "-g"], {});
    // -w prints both literal hex and encoded bytes without a discriminator.
    // -g tags bytes with 0x on stderr, followed by an optional display string.
    if (result.status === 0) {
      const plain = /^password: "(.*)"\n?$/.exec(result.stderr);
      if (plain) return plain[1];
      const encoded = /^password: 0x((?:[0-9a-fA-F]{2})+)(?: +".*")?\n?$/.exec(result.stderr);
      if (encoded) {
        const bytes = Buffer.from(encoded[1], "hex");
        if (isUtf8(bytes)) return bytes.toString("utf8");
      }
      throw new KeyringError("Can't decode password from keychain");
    }
    if (result.status === SECURITY_ITEM_NOT_FOUND) return null;
    throw securityFailure(result, "Can't get password from keychain", KeyringError);
  }

  setPassword(service: string, account: string, password: string): void {
    const prefix = "Can't store password on keychain";
    const line = ["add-generic-password", "-U", "-s", securityQuote(service), "-a", securityQuote(account), "-w", securityQuote(password)].join(" ");
    if (/[\r\n\0]/.test(line)) throw new PasswordSetError(`${prefix}: line breaks cannot be stored`);
    if (Buffer.byteLength(line) > SECURITY_MAX_COMMAND_BYTES) throw new PasswordSetError(`${prefix}: secret too long`);
    // Interactive mode reads the command from stdin, keeping the secret out of
    // the process list, where `-w <password>` in argv would show it.
    const result = this.runner(SECURITY_COMMAND, ["-i"], { input: `${line}\n` });
    if (result.status !== 0) throw securityFailure(result, prefix, PasswordSetError);
  }

  deletePassword(service: string, account: string): void {
    const result = this.runner(SECURITY_COMMAND, ["delete-generic-password", "-s", service, "-a", account], {});
    if (result.status !== 0) throw securityFailure(result, "Can't delete password in keychain", PasswordDeleteError);
  }
}

export class SecretServiceKeyring implements KeyringBackend {
  constructor(private readonly runner: CommandRunner, private readonly env: Env) {}

  getPassword(service: string, account: string): string | null {
    const result = this.run(["lookup", ...query(service, account)]);
    if (result.status === 0) return result.stdout;
    // secret-tool exits 1 silently when nothing matches and prints why otherwise.
    if (!result.stderr.trim()) return null;
    throw new KeyringError("secret-tool lookup failed");
  }

  setPassword(service: string, account: string, password: string): void {
    const label = `Password for '${account}' on '${service}'`;
    const args = ["store", `--label=${label}`, ...query(service, account), "application", SECRET_SERVICE_APPLICATION];
    const result = this.run(args, password);
    if (result.status !== 0) throw new PasswordSetError("secret-tool store failed");
  }

  deletePassword(service: string, account: string): void {
    if (this.getPassword(service, account) === null) throw new PasswordDeleteError("No such password!");
    const result = this.run(["clear", ...query(service, account)]);
    if (result.status !== 0) throw new PasswordDeleteError("secret-tool clear failed");
  }

  private run(args: string[], input?: string): CommandResult {
    // The environment is read per call: the session bus may be discovered later.
    const result = this.runner(SECRET_TOOL_COMMAND, args, input === undefined ? { env: this.env } : { input, env: this.env });
    if (result.missing) throw new NoKeyringError(NO_KEYRING_MESSAGE);
    return result;
  }
}

/** python-keyring's default scheme query: `{username, service}`. */
function query(service: string, account: string): string[] {
  return ["username", account, "service", service];
}

export interface KeyringSelection {
  env: Env;
  platform: string;
  runner?: CommandRunner;
}

function platformKeyring(platform: string, runner: CommandRunner, env: Env): KeyringBackend {
  if (platform === "darwin") return new MacOSKeyring(runner);
  if (platform === "linux") return new SecretServiceKeyring(runner, env);
  return new FailKeyring();
}

/**
 * The backend python-keyring would use: the one named in
 * PYTHON_KEYRING_BACKEND when set (even empty), else the platform's.
 */
export function selectKeyring({ env, platform, runner = nodeCommandRunner }: KeyringSelection): KeyringBackend {
  if (backendForTesting !== null) return backendForTesting;
  const name = env[KEYRING_BACKEND_ENV];
  if (name === undefined) return platformKeyring(platform, runner, env);
  if (name === NULL_BACKEND) return new NullKeyring();
  if (name === FAIL_BACKEND) return new FailKeyring();
  if (name === MACOS_BACKEND && platform === "darwin") return new MacOSKeyring(runner);
  if (name === SECRET_SERVICE_BACKEND && platform === "linux") return new SecretServiceKeyring(runner, env);
  return new UnavailableKeyring(name);
}

let backendForTesting: KeyringBackend | null = null;

/**
 * Test-only: every selectKeyring call returns `backend` until the returned
 * restore runs, so a CLI subprocess can be pointed at a scratch keyring the
 * way the reference's tests name one in PYTHON_KEYRING_BACKEND.
 */
export function replaceKeyringForTesting(backend: KeyringBackend): () => void {
  const previous = backendForTesting;
  backendForTesting = backend;
  return () => {
    backendForTesting = previous;
  };
}

/** Runs a command synchronously; never logs its input or output. */
export const nodeCommandRunner: CommandRunner = (command, args, options) => {
  const result = spawnSync(command, args, {
    input: options.input ?? "",
    env: options.env as NodeJS.ProcessEnv | undefined,
    encoding: "utf8",
    stdio: "pipe",
  });
  const missing = (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", missing };
};
