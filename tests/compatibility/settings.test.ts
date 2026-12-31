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
import { type KeyringEntries, TEST_USERNAME, UFPB_SERVICE, generatedSecret, lookupProfile, testContext } from "../support/credentials-fixtures.js";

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
