import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  FAIL_BACKEND,
  KEYRING_BACKEND_ENV,
  NULL_BACKEND,
  NoKeyringError,
  KeyringError,
  KeyringLocked,
  PasswordDeleteError,
  PasswordSetError,
  SECURITY_COMMAND,
  SECRET_TOOL_COMMAND,
  selectKeyring,
} from "../../packages/credentials/src/keyring.js";
import type { CommandResult, CommandRunner, RunOptions } from "../../packages/credentials/src/keyring.js";

const SERVICE = "sigaa-ufpb";
const ACCOUNT = "aluno.teste";
const NO_KEYRING_MESSAGE =
  "No recommended backend was available. Install a recommended 3rd party backend package; or, install the keyrings.alt package if you want to use the non-recommended backends. See https://pypi.org/project/keyring for details.";

interface Call {
  command: string;
  args: readonly string[];
  options: RunOptions;
}

function fakeRunner(...results: Partial<CommandResult>[]): CommandRunner & { calls: Call[] } {
  const calls: Call[] = [];
  const runner = ((command, args, options) => {
    calls.push({ command, args, options });
    const result = results.shift() ?? {};
    return { status: 0, stdout: "", stderr: "", missing: false, ...result };
  }) as CommandRunner & { calls: Call[] };
  runner.calls = calls;
  return runner;
}

function secret(): string {
  return randomBytes(12).toString("base64url");
}

test("the null backend named in PYTHON_KEYRING_BACKEND reads nothing and runs nothing", () => {
  const runner = fakeRunner();
  const keyring = selectKeyring({ env: { [KEYRING_BACKEND_ENV]: NULL_BACKEND }, platform: "darwin", runner });
  assert.equal(keyring.getPassword(SERVICE, ACCOUNT), null);
  keyring.setPassword(SERVICE, ACCOUNT, secret());
  keyring.deletePassword(SERVICE, ACCOUNT);
  assert.equal(runner.calls.length, 0);
});

test("the fail backend raises NoKeyringError with python-keyring's message on every operation", () => {
  const runner = fakeRunner();
  const keyring = selectKeyring({ env: { [KEYRING_BACKEND_ENV]: FAIL_BACKEND }, platform: "linux", runner });
  for (const operation of [
    () => keyring.getPassword(SERVICE, ACCOUNT),
    () => keyring.setPassword(SERVICE, ACCOUNT, secret()),
    () => keyring.deletePassword(SERVICE, ACCOUNT),
  ]) {
    assert.throws(operation, (error: Error) => error instanceof NoKeyringError && error.name === "NoKeyringError" && error.message === NO_KEYRING_MESSAGE);
  }
  assert.equal(runner.calls.length, 0);
});

test("an unloadable PYTHON_KEYRING_BACKEND fails each operation instead of picking another backend", () => {
  for (const name of ["", "keyring.backends.nope.Keyring"]) {
    const runner = fakeRunner();
    const keyring = selectKeyring({ env: { [KEYRING_BACKEND_ENV]: name }, platform: "darwin", runner });
    assert.throws(() => keyring.getPassword(SERVICE, ACCOUNT), KeyringError);
    assert.equal(runner.calls.length, 0);
  }
});

test("a platform with no ported backend behaves like python-keyring's fail backend", () => {
  const keyring = selectKeyring({ env: {}, platform: "win32", runner: fakeRunner() });
  assert.throws(() => keyring.getPassword(SERVICE, ACCOUNT), NoKeyringError);
});

test("macOS reads the generic password item for service and account", () => {
  const stored = secret();
  const runner = fakeRunner({ stderr: `password: "${stored}"\n` });
  const keyring = selectKeyring({ env: {}, platform: "darwin", runner });
  assert.equal(keyring.getPassword(SERVICE, ACCOUNT), stored);
  assert.deepEqual(runner.calls.map(call => [call.command, call.args]), [
    [SECURITY_COMMAND, ["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-g"]],
  ]);
});

test("the macOS backend is also selectable by its python-keyring name", () => {
  const stored = secret();
  const runner = fakeRunner({ stderr: `password: "${stored}"\n` });
  const keyring = selectKeyring({ env: { [KEYRING_BACKEND_ENV]: "keyring.backends.macOS.Keyring" }, platform: "darwin", runner });
  assert.equal(keyring.getPassword(SERVICE, ACCOUNT), stored);
});

test("macOS distinguishes accented UTF-8 from literal hex and embedded quotes", () => {
  const accented = `${secret()}ção`;
  const hex = Buffer.from(accented).toString("hex").toUpperCase();
  const quoted = `${secret()}"`;
  const runner = fakeRunner(
    { stderr: `password: 0x${hex}  "escaped display"\n` },
    { stderr: `password: "${hex}"\n` },
    { stderr: `password: "${quoted}"\n` },
    { stderr: `password: 0xFF  "${accented}"\n` },
  );
  const keyring = selectKeyring({ env: {}, platform: "darwin", runner });
  for (const expected of [accented, hex, quoted]) assert.equal(keyring.getPassword(SERVICE, ACCOUNT), expected);
  assert.throws(() => keyring.getPassword(SERVICE, ACCOUNT),
    (error: Error) => error instanceof KeyringError && !error.message.includes(accented));
});

test("macOS maps item-not-found to null and other failures to keyring errors", () => {
  const ITEM_NOT_FOUND = 44;
  const USER_DENIED = 128;
  const UNKNOWN = 51;
  assert.equal(selectKeyring({ env: {}, platform: "darwin", runner: fakeRunner({ status: ITEM_NOT_FOUND }) }).getPassword(SERVICE, ACCOUNT), null);
  assert.throws(
    () => selectKeyring({ env: {}, platform: "darwin", runner: fakeRunner({ status: USER_DENIED }) }).getPassword(SERVICE, ACCOUNT),
    (error: Error) => error instanceof KeyringLocked && error.name === "KeyringLocked",
  );
  assert.throws(
    () => selectKeyring({ env: {}, platform: "darwin", runner: fakeRunner({ status: UNKNOWN }) }).getPassword(SERVICE, ACCOUNT),
    (error: Error) => error instanceof KeyringError && error.name === "KeyringError",
  );
  assert.throws(
    () => selectKeyring({ env: {}, platform: "darwin", runner: fakeRunner({ status: null, missing: true }) }).getPassword(SERVICE, ACCOUNT),
    KeyringError,
  );
});

test("macOS writes through the interactive prompt so the secret never reaches argv", () => {
  const stored = `${secret()} "quoted" \\back 'single'`;
  const runner = fakeRunner();
  selectKeyring({ env: {}, platform: "darwin", runner }).setPassword(SERVICE, ACCOUNT, stored);
  assert.equal(runner.calls.length, 1);
  const [call] = runner.calls;
  assert.equal(call.command, SECURITY_COMMAND);
  assert.deepEqual(call.args, ["-i"]);
  assert.ok(!call.args.some(arg => arg.includes(stored)));
  const quote = (text: string) => `"${text.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
  assert.equal(call.options.input, `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(ACCOUNT)} -w ${quote(stored)}\n`);
});

test("macOS refuses a secret the interactive prompt cannot carry, without running anything", () => {
  const TOO_LONG = 5000;
  for (const stored of [`${secret()}\nsecond line`, `${secret()}\r`, "x".repeat(TOO_LONG)]) {
    const runner = fakeRunner();
    assert.throws(() => selectKeyring({ env: {}, platform: "darwin", runner }).setPassword(SERVICE, ACCOUNT, stored), PasswordSetError);
    assert.equal(runner.calls.length, 0);
  }
});

test("macOS write failures are PasswordSetError and never carry the secret", () => {
  const stored = secret();
  for (const [status, type] of [[45, PasswordSetError], [128, KeyringLocked]] as const) {
    assert.throws(
      () => selectKeyring({ env: {}, platform: "darwin", runner: fakeRunner({ status, stderr: "boom" }) }).setPassword(SERVICE, ACCOUNT, stored),
      (error: Error) => error instanceof type && !error.message.includes(stored),
    );
  }
});

test("macOS deletes the item and reports a missing one as PasswordDeleteError", () => {
  const runner = fakeRunner();
  selectKeyring({ env: {}, platform: "darwin", runner }).deletePassword(SERVICE, ACCOUNT);
  assert.deepEqual(runner.calls.map(call => [call.command, call.args]), [
    [SECURITY_COMMAND, ["delete-generic-password", "-s", SERVICE, "-a", ACCOUNT]],
  ]);
  assert.throws(
    () => selectKeyring({ env: {}, platform: "darwin", runner: fakeRunner({ status: 44 }) }).deletePassword(SERVICE, ACCOUNT),
    PasswordDeleteError,
  );
});

test("Linux looks up the Secret Service item by python-keyring's service and username attributes", () => {
  const stored = secret();
  const env = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
  const runner = fakeRunner({ stdout: stored });
  assert.equal(selectKeyring({ env, platform: "linux", runner }).getPassword(SERVICE, ACCOUNT), stored);
  assert.deepEqual(runner.calls.map(call => [call.command, call.args]), [
    [SECRET_TOOL_COMMAND, ["lookup", "username", ACCOUNT, "service", SERVICE]],
  ]);
  assert.equal(runner.calls[0].options.env, env);
});

test("Linux treats a silent lookup failure as absent and a reported one as an error", () => {
  assert.equal(selectKeyring({ env: {}, platform: "linux", runner: fakeRunner({ status: 1 }) }).getPassword(SERVICE, ACCOUNT), null);
  assert.throws(
    () => selectKeyring({ env: {}, platform: "linux", runner: fakeRunner({ status: 1, stderr: "secret-tool: Cannot autolaunch D-Bus\n" }) }).getPassword(SERVICE, ACCOUNT),
    KeyringError,
  );
});

test("Linux without secret-tool behaves like python-keyring with no viable backend", () => {
  const keyring = selectKeyring({ env: {}, platform: "linux", runner: fakeRunner({ status: null, missing: true }) });
  assert.throws(() => keyring.getPassword(SERVICE, ACCOUNT), (error: Error) => error instanceof NoKeyringError && error.message === NO_KEYRING_MESSAGE);
});

test("Linux stores with python-keyring's label and attributes and passes the secret on stdin", () => {
  const stored = secret();
  const runner = fakeRunner();
  selectKeyring({ env: {}, platform: "linux", runner }).setPassword(SERVICE, ACCOUNT, stored);
  assert.deepEqual(runner.calls.map(call => [call.command, call.args, call.options.input]), [
    [SECRET_TOOL_COMMAND, [
      "store", `--label=Password for '${ACCOUNT}' on '${SERVICE}'`,
      "username", ACCOUNT, "service", SERVICE, "application", "Python keyring library",
    ], stored],
  ]);
  assert.throws(
    () => selectKeyring({ env: {}, platform: "linux", runner: fakeRunner({ status: 1, stderr: "denied" }) }).setPassword(SERVICE, ACCOUNT, stored),
    (error: Error) => error instanceof PasswordSetError && !error.message.includes(stored),
  );
});

test("Linux deletes an existing item and refuses a missing one like python-keyring", () => {
  const runner = fakeRunner({ stdout: secret() }, {});
  selectKeyring({ env: {}, platform: "linux", runner }).deletePassword(SERVICE, ACCOUNT);
  assert.deepEqual(runner.calls.map(call => call.args), [
    ["lookup", "username", ACCOUNT, "service", SERVICE],
    ["clear", "username", ACCOUNT, "service", SERVICE],
  ]);
  assert.throws(
    () => selectKeyring({ env: {}, platform: "linux", runner: fakeRunner({ status: 1 }) }).deletePassword(SERVICE, ACCOUNT),
    (error: Error) => error instanceof PasswordDeleteError && error.message === "No such password!",
  );
});
