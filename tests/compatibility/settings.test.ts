import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOSTED_MODE,
  KEYRING_ACTIVE_INSTITUTION,
  KEYRING_ACTIVE_USERNAME,
  KEYRING_SETTINGS_SERVICE,
  LOCAL_MODE,
  MAX_SYNC_SESSIONS,
  PASSWORD_ENV,
  SESSION_ENV,
  SYNC_SESSIONS_ENV,
  Settings,
  defaultDownloadDir,
  defaultInstitution,
  defaultMode,
  defaultSyncSessions,
  defaultUsername,
  ensureSessionBus,
  secretEnv,
} from "../../packages/credentials/src/settings.js";
import type { SessionBusProbe, PathInfo } from "../../packages/credentials/src/settings.js";
import { probeSettings } from "../support/settings-probe.js";
import type { KeyringEntries, SettingsOutcome, SettingsScenario } from "../support/settings-probe.js";
import { TEST_USERNAME, UFPB_SERVICE, generatedSecret, lookupProfile, testContext } from "../support/credentials-fixtures.js";
import type { TestContext } from "../support/credentials-fixtures.js";

const KEYRING_WARNING = (what: string, type: string) =>
  `Cannot read ${what} from OS keyring (${type}); check session D-Bus and keyring availability`;

function withHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "sigaa-settings-"));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// --- tests/test_config.py ---

test("mode defaults to local when unset", () => {
  assert.equal(defaultMode({}), LOCAL_MODE);
});

test("mode defaults to local when empty", () => {
  assert.equal(defaultMode({ SIGAA_MODE: "   " }), LOCAL_MODE);
});

test("mode reads hosted ignoring case and padding", () => {
  assert.equal(defaultMode({ SIGAA_MODE: "  HOSTED " }), HOSTED_MODE);
});

test("mode rejects an unknown value", () => {
  assert.throws(() => defaultMode({ SIGAA_MODE: "hosted-v2" }), { message: "SIGAA_MODE must be one of: local, hosted (got 'hosted-v2')" });
});

// --- the rest of sigaa/config.py ---

test("sync sessions default to the maximum and accept only 1..MAX", () => {
  assert.equal(defaultSyncSessions({}), MAX_SYNC_SESSIONS);
  assert.equal(defaultSyncSessions({ [SYNC_SESSIONS_ENV]: "1" }), 1);
  assert.equal(defaultSyncSessions({ [SYNC_SESSIONS_ENV]: "07" }), MAX_SYNC_SESSIONS);
  for (const raw of ["0", "8", "", " 3", "+3", "2.0", "abc"]) {
    assert.throws(() => defaultSyncSessions({ [SYNC_SESSIONS_ENV]: raw }), { message: "SIGAA_SYNC_SESSIONS must be between 1 and 7" }, raw);
  }
});

test("the institution comes from SIGAA_INSTITUTION, then the keyring, then the default", () => {
  withHome(home => {
    const active: KeyringEntries = [[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufcg"]];
    assert.equal(defaultInstitution(testContext({ SIGAA_INSTITUTION: "ufg" }, active, home)), "ufg");
    assert.equal(defaultInstitution(testContext({}, active, home)), "ufcg");
    assert.equal(defaultInstitution(testContext({ SIGAA_INSTITUTION: "" }, active, home)), "ufcg");
    assert.equal(defaultInstitution(testContext({}, [], home)), "ufpb");
    assert.equal(defaultInstitution(testContext({}, null, home)), "ufpb");
    assert.throws(() => defaultInstitution(testContext({}, [[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "nope"]], home)), { message: "unknown institution: 'nope'" });
  });
});

test("the username comes from SIGAA_USER, else the institution's saved account; a keyring failure warns", () => {
  withHome(home => {
    const saved: KeyringEntries = [[UFPB_SERVICE, KEYRING_ACTIVE_USERNAME, TEST_USERNAME], ["sigaa-ufg", KEYRING_ACTIVE_USERNAME, "ufg.user"]];
    assert.equal(defaultUsername(testContext({ SIGAA_USER: "env.user" }, saved, home)), "env.user");
    assert.equal(defaultUsername(testContext({}, saved, home)), TEST_USERNAME);
    assert.equal(defaultUsername(testContext({}, saved, home), "ufg"), "ufg.user");
    assert.equal(defaultUsername(testContext({}, [[UFPB_SERVICE, KEYRING_ACTIVE_USERNAME, ""]], home)), null);
    const failing = testContext({}, null, home);
    assert.equal(defaultUsername(failing), null);
    assert.deepEqual(failing.warnings, [KEYRING_WARNING("account", "NoKeyringError")]);
  });
});

test("the download directory sits next to the store unless SIGAA_DOWNLOAD_DIR overrides it", () => {
  withHome(home => {
    assert.equal(defaultDownloadDir(testContext({ SIGAA_DOWNLOAD_DIR: "~/dl" }, [], home)), join(home, "dl"));
    assert.equal(defaultDownloadDir(testContext({ SIGAA_DB: "/srv/x/y.db" }, [], home)), "/srv/x/downloads");
    assert.equal(defaultDownloadDir(testContext({}, [], home)), join(home, ".local/share/sigaa-tools/downloads"));
    assert.equal(
      defaultDownloadDir(testContext({}, [[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufcg"]], home)),
      join(home, ".local/share/sigaa-tools/ufcg/downloads"),
    );
  });
});

test("the secret's environment fallback follows the auth mode", () => {
  assert.equal(secretEnv(lookupProfile("ufpb")), PASSWORD_ENV);
  assert.equal(secretEnv(lookupProfile("ufg")), SESSION_ENV);
});

test("session mode never takes SIGAA_PASS and says why", () => {
  withHome(home => {
    const context = testContext({ SIGAA_USER: TEST_USERNAME, [PASSWORD_ENV]: generatedSecret() }, [], home);
    const settings = new Settings(context, { institution: "ufg" });
    assert.equal(
      settings.credentialsProblem(),
      "missing credentials: no session for account 'aluno.teste' in the keyring (run `sigaa login`; SIGAA_SESSION is an optional fallback)" +
        ". SIGAA_PASS is not used for UFG (provisional): its login needs a browser sign-in",
    );
  });
});

test("password mode never takes SIGAA_SESSION and says why", () => {
  withHome(home => {
    const context = testContext({ SIGAA_USER: TEST_USERNAME, [SESSION_ENV]: generatedSecret() }, [], home);
    assert.equal(
      new Settings(context).credentialsProblem(),
      "missing credentials: no password for account 'aluno.teste' in the keyring (run `sigaa login`; SIGAA_PASS is an optional fallback)" +
        ". SIGAA_SESSION is not used for UFPB: its login takes a password",
    );
  });
});

test("a failing keyring falls back to the environment password with a warning", () => {
  withHome(home => {
    const password = generatedSecret();
    const context = testContext({ SIGAA_USER: TEST_USERNAME, [PASSWORD_ENV]: password }, null, home);
    const settings = new Settings(context);
    assert.equal(settings.resolvePassword(), password);
    assert.deepEqual(context.warnings, [KEYRING_WARNING("password", "NoKeyringError")]);
  });
});

test("Settings fills institution, store path, username and sync sessions from the context", () => {
  withHome(home => {
    const context = testContext({}, [
      [KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufg"],
      ["sigaa-ufg", KEYRING_ACTIVE_USERNAME, TEST_USERNAME],
    ], home);
    const settings = new Settings(context);
    assert.deepEqual(
      [settings.institution, settings.dbPath, settings.username, settings.syncSessions],
      ["ufg", join(home, ".local/share/sigaa-tools/ufg/sigaa.db"), TEST_USERNAME, MAX_SYNC_SESSIONS],
    );
    assert.throws(() => new Settings(context, { institution: "nope" }), { message: "unknown institution: 'nope'" });
  });
});

// --- ensure_session_bus (Linux only) ---

const UID = 1000;
const DIRECTORY_MODE = 0o700;
const SOCKET_MODE = 0o755;
const GROUP_WRITABLE = 0o770;

function probe(entries: Record<string, PathInfo>): SessionBusProbe {
  return {
    uid: () => UID,
    lstat: path => {
      const info = entries[path];
      if (!info) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return info;
    },
  };
}

const directory = (mode = DIRECTORY_MODE, uid = UID): PathInfo => ({ isDirectory: () => true, isSocket: () => false, mode, uid });
const socket = (uid = UID): PathInfo => ({ isDirectory: () => false, isSocket: () => true, mode: SOCKET_MODE, uid });

test("session bus discovery prefers XDG_RUNTIME_DIR and percent-encodes the address", () => {
  const env: Record<string, string | undefined> = { XDG_RUNTIME_DIR: "/tmp/run dir" };
  ensureSessionBus(env, "linux", probe({ "/tmp/run dir": directory(), "/tmp/run dir/bus": socket() }));
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/run%20dir/bus");
});

test("session bus discovery falls back to /run/user/<uid> and skips unsafe candidates", () => {
  const env: Record<string, string | undefined> = { XDG_RUNTIME_DIR: "/tmp/shared" };
  ensureSessionBus(env, "linux", probe({
    "/tmp/shared": directory(GROUP_WRITABLE), "/tmp/shared/bus": socket(),
    [`/run/user/${UID}`]: directory(), [`/run/user/${UID}/bus`]: socket(),
  }));
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, `unix:path=/run/user/${UID}/bus`);
});

test("session bus discovery keeps explicit addresses, other platforms and foreign sockets untouched", () => {
  const explicit: Record<string, string | undefined> = { DBUS_SESSION_BUS_ADDRESS: "tcp:host=x" };
  ensureSessionBus(explicit, "linux", probe({ [`/run/user/${UID}`]: directory(), [`/run/user/${UID}/bus`]: socket() }));
  assert.equal(explicit.DBUS_SESSION_BUS_ADDRESS, "tcp:host=x");
  const mac: Record<string, string | undefined> = {};
  ensureSessionBus(mac, "darwin", probe({ [`/run/user/${UID}`]: directory(), [`/run/user/${UID}/bus`]: socket() }));
  assert.equal(mac.DBUS_SESSION_BUS_ADDRESS, undefined);
  const foreign: Record<string, string | undefined> = { XDG_RUNTIME_DIR: "relative" };
  ensureSessionBus(foreign, "linux", probe({ relative: directory(), "relative/bus": socket(), [`/run/user/${UID}`]: directory(), [`/run/user/${UID}/bus`]: socket(UID + 1) }));
  assert.equal(foreign.DBUS_SESSION_BUS_ADDRESS, undefined);
});

// --- parity with sigaa.config through the probe ---

function typescriptOutcome(scenario: SettingsScenario, context: TestContext): SettingsOutcome {
  const kwargs = (scenario.kwargs ?? {}) as { institution?: string; username?: string; db_path?: string };
  const run = (): unknown => {
    switch (scenario.call) {
      case "default_mode": return defaultMode(context.env);
      case "default_sync_sessions": return defaultSyncSessions(context.env);
      case "default_institution": return defaultInstitution(context);
      case "default_username": return defaultUsername(context, kwargs.institution);
      case "default_download_dir": return defaultDownloadDir(context);
    }
    const settings = new Settings(context, { institution: kwargs.institution, username: kwargs.username, dbPath: kwargs.db_path });
    switch (scenario.call) {
      case "Settings.fields":
        return { institution: settings.institution, db_path: settings.dbPath, username: settings.username, sync_sessions: settings.syncSessions };
      case "Settings.require_credentials": return settings.requireCredentials();
      case "Settings.credentials_problem": return settings.credentialsProblem();
      case "Settings.resolve_password": return settings.resolvePassword();
    }
    throw new Error(`no TypeScript counterpart for ${scenario.call}`);
  };
  try {
    return { ok: run(), warnings: context.warnings };
  } catch (error) {
    // Python's ValueError has no TypeScript class of that name; the message carries the meaning.
    const type = (error as Error).name === "MissingCredentialsError" ? "MissingCredentialsError" : "ValueError";
    return { error: { type, message: (error as Error).message }, warnings: context.warnings };
  }
}

function parityScenarios(): SettingsScenario[] {
  const password = generatedSecret();
  const other = generatedSecret();
  const login: KeyringEntries = [[UFPB_SERVICE, KEYRING_ACTIVE_USERNAME, TEST_USERNAME], [UFPB_SERVICE, TEST_USERNAME, password]];
  const activeUfcg: KeyringEntries = [[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufcg"]];
  const activeUfg: KeyringEntries = [[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "ufg"], ["sigaa-ufg", KEYRING_ACTIVE_USERNAME, TEST_USERNAME]];
  const scenario = (call: string, env: Record<string, string>, keyring: KeyringEntries | null, kwargs?: Record<string, unknown>): SettingsScenario =>
    ({ call, env, keyring, ...(kwargs ? { kwargs } : {}) });
  return [
    ...["", "   ", "  HOSTED ", "local", "hosted-v2"].map(mode => scenario("default_mode", mode ? { SIGAA_MODE: mode } : {}, [])),
    scenario("default_sync_sessions", {}, []),
    ...["1", "7", "07", "0", "8", "", " 3", "+3", "abc"].map(raw => scenario("default_sync_sessions", { [SYNC_SESSIONS_ENV]: raw }, [])),
    scenario("default_institution", { SIGAA_INSTITUTION: "ufg" }, activeUfcg),
    scenario("default_institution", {}, activeUfcg),
    scenario("default_institution", { SIGAA_INSTITUTION: "" }, activeUfcg),
    scenario("default_institution", {}, []),
    scenario("default_institution", {}, null),
    scenario("default_institution", {}, [[KEYRING_SETTINGS_SERVICE, KEYRING_ACTIVE_INSTITUTION, "nope"]]),
    scenario("default_institution", { SIGAA_INSTITUTION: "bogus" }, []),
    scenario("default_username", { SIGAA_USER: "env.user" }, login),
    scenario("default_username", {}, login),
    scenario("default_username", {}, activeUfg),
    scenario("default_username", {}, activeUfg, { institution: "ufpb" }),
    scenario("default_username", {}, null),
    scenario("default_download_dir", { SIGAA_DOWNLOAD_DIR: "~/dl" }, []),
    scenario("default_download_dir", { SIGAA_DB: "/srv/x/y.db" }, []),
    scenario("default_download_dir", { XDG_DATA_HOME: "/srv/data" }, activeUfcg),
    scenario("default_download_dir", {}, []),
    scenario("Settings.fields", {}, activeUfg),
    scenario("Settings.fields", { SIGAA_INSTITUTION: "ufcg" }, login, { username: "explicit" }),
    scenario("Settings.fields", {}, login, { institution: "ufg", db_path: "/srv/t.db" }),
    scenario("Settings.fields", {}, [], { institution: "nope" }),
    scenario("Settings.fields", { [SYNC_SESSIONS_ENV]: "9" }, []),
    scenario("Settings.fields", {}, null),
    scenario("Settings.require_credentials", {}, login),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME, SIGAA_PASS: password }, [[UFPB_SERVICE, KEYRING_ACTIVE_USERNAME, "someone.else"], [UFPB_SERVICE, "someone.else", other]]),
    scenario("Settings.require_credentials", { SIGAA_PASS: other }, login),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME }, [[UFPB_SERVICE, TEST_USERNAME, password]]),
    scenario("Settings.require_credentials", {}, []),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME }, []),
    scenario("Settings.require_credentials", { SIGAA_USER: "o'brien" }, []),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME, SIGAA_PASS: password }, [], { institution: "ufg" }),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME, SIGAA_SESSION: password }, [], { institution: "ufg" }),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME, SIGAA_SESSION: password }, []),
    scenario("Settings.require_credentials", { SIGAA_USER: TEST_USERNAME, SIGAA_PASS: password }, null),
    scenario("Settings.credentials_problem", {}, login),
    scenario("Settings.credentials_problem", { SIGAA_USER: TEST_USERNAME }, [[UFPB_SERVICE, "unrelated", password]]),
    scenario("Settings.resolve_password", { SIGAA_PASS: password }, []),
    scenario("Settings.resolve_password", {}, login, { username: "" }),
  ];
}

test("config functions and Settings match sigaa.config for the same environment and keyring", t => {
  withHome(home => {
    const scenarios = parityScenarios();
    const python = probeSettings(home, scenarios);
    if (python === null) {
      t.skip("no Python reference interpreter configured");
      return;
    }
    const typescript = scenarios.map(scenario => typescriptOutcome(scenario, testContext(scenario.env, scenario.keyring, home)));
    const differing = scenarios
      .map((scenario, index) => ({ scenario, index }))
      .filter(({ index }) => JSON.stringify(python[index]) !== JSON.stringify(typescript[index]));
    for (const { scenario, index } of differing) {
      assert.deepStrictEqual(typescript[index], python[index], `${scenario.call} ${JSON.stringify(scenario.env)} ${JSON.stringify(scenario.kwargs ?? {})}`);
    }
    assert.equal(differing.length, 0);
  });
});
