/**
 * `sigaa sync` and `sigaa watch` handlers: exit codes and the stdout contract.
 * Ports the CLI tests of tests/test_watch.py and tests/test_sync_capabilities.py,
 * run in-process with the scripted FakeSigaa.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { LoginRejectedError } from "../../packages/core/src/domain/errors.js";
import { sync, type SyncSettings } from "../../packages/sigaa-client/src/services/sync.js";
import { runOnce, type RunOnceOptions } from "../../packages/sigaa-client/src/services/watch.js";
import type { ParsedValues } from "../../apps/cli/src/args.js";
import { UsageError } from "../../apps/cli/src/args.js";
import {
  EXIT_WATCH_FAILED,
  parseInterval,
  syncCommand,
  validateWatchValues,
  watchCommand,
  type LiveContext,
} from "../../apps/cli/src/sync-commands.js";
import { FakeSigaa, fakeSettings, installPartialInstitution, partialClient, TempStore } from "../support/fake-sigaa.js";
import { readFixture } from "../support/parser-parity.js";

const REMOTE_ID = "900001";
const REMOTE_CODE = "TEST0001";
const REMOTE_NEWS_ID = "90000001";
const NOON = new Date(2026, 8, 14, 12, 5, 9);

interface Outcome {
  code: number;
  out: string;
  err: string;
  sleeps: number[];
}

interface Cli {
  fake: FakeSigaa;
  settings: SyncSettings;
  run(command: "sync" | "watch", flags: string[], extra?: Partial<LiveContext>): Promise<Outcome>;
}

/** argparse-style flags to parsed values, through the watch validator. */
function values(command: string, flags: string[]): ParsedValues {
  const parsed: ParsedValues = {};
  for (let index = 0; index < flags.length; index++) {
    const name = flags[index].replace(/^--/, "").replace(/-/g, "_");
    if (name === "interval") parsed.interval = flags[++index];
    else parsed[name] = true;
  }
  if (command === "watch") validateWatchValues(parsed);
  return parsed;
}

function withCli(setup: (fake: FakeSigaa) => void, check: (cli: Cli) => Promise<void>) {
  return async () => {
    const store = new TempStore();
    const fake = new FakeSigaa();
    setup(fake);
    const settings = fakeSettings(store.path);
    const runSync = (given: SyncSettings, fetchBodies: boolean) => sync(given, fetchBodies, { clientFactory: fake.factory });
    const cli: Cli = {
      fake,
      settings,
      async run(command, flags, extra = {}) {
        let out = "";
        let err = "";
        const sleeps: number[] = [];
        const context: LiveContext = {
          settings,
          values: values(command, flags),
          out: text => { out += text; },
          err: text => { err += text; },
          runSync,
          runWatch: (given: SyncSettings, options: RunOnceOptions) => runOnce(given, { ...options, runner: runSync }),
          sleep: async seconds => { sleeps.push(seconds); },
          now: () => NOON,
          ...extra,
        };
        const code = await (command === "sync" ? syncCommand : watchCommand)(context);
        return { code, out, err, sleeps };
      },
    };
    try {
      await check(cli);
    } finally {
      store.dispose();
    }
  };
}

function remoteClass(fake: FakeSigaa): void {
  fake.addClass(REMOTE_ID, REMOTE_CODE, "news_remote_class.html");
  fake.bodies.set(REMOTE_NEWS_ID, readFixture("news_remote_class_body.html"));
}

function jsonl(stdout: string): Array<Record<string, unknown>> {
  return stdout.split("\n").filter(Boolean).map(line => JSON.parse(line));
}

test("unchanged runs serialize to identical bytes", withCli(remoteClass, async cli => {
  await cli.run("watch", ["--once", "--json"]);

  const second = await cli.run("watch", ["--once", "--json"]);
  const third = await cli.run("watch", ["--once", "--json"]);

  assert.equal(second.out, third.out);
  assert.equal(JSON.parse(second.out).status, "no_changes");
}));

for (const flags of [[], ["--json"], ["--jsonl"]]) {
  test(`a failure exits zero without --fail-on-error (${flags.join(" ") || "human"})`, withCli(remoteClass, async cli => {
    cli.fake.failure = new LoginRejectedError("login failed");

    assert.equal((await cli.run("watch", ["--once", ...flags])).code, 0);
  }));

  test(`a failure exits non-zero with --fail-on-error (${flags.join(" ") || "human"})`, withCli(remoteClass, async cli => {
    cli.fake.failure = new LoginRejectedError("login failed");

    assert.equal((await cli.run("watch", ["--once", "--fail-on-error", ...flags])).code, EXIT_WATCH_FAILED);
  }));
}

test("success exits zero with --fail-on-error", withCli(remoteClass, async cli => {
  assert.equal((await cli.run("watch", ["--once", "--fail-on-error", "--json"])).code, 0);
}));

test("the loop stops at the first failure with --fail-on-error", withCli(remoteClass, async cli => {
  cli.fake.failure = new LoginRejectedError("login failed");

  const result = await cli.run("watch", ["--jsonl", "--fail-on-error"]);

  assert.equal(result.code, EXIT_WATCH_FAILED);
  assert.deepEqual(result.sleeps, [], "must not sleep after failure");
  assert.deepEqual(jsonl(result.out).map(event => event.type), ["error", "sync"]);
}));

test("JSONL stdout is only JSON and ends with a sync event", withCli(remoteClass, async cli => {
  const first = await cli.run("watch", ["--once", "--jsonl", "--bodies"]);
  const second = await cli.run("watch", ["--once", "--jsonl"]);

  const firstEvents = jsonl(first.out);
  assert.deepEqual(firstEvents.map(event => [event.type, event.status]), [["news", "new"], ["sync", "changes"]]);
  assert.equal(firstEvents[firstEvents.length - 1].event_count, 1);
  assert.equal(second.out,
    '{"type": "sync", "status": "no_changes", "event_count": 0, "classes": [{"class_id": "900001", "class_code": "TEST0001", ' +
    '"news_found": 1, "news_new": 0, "materials_new": 0, "deadlines_new": 0, "grades_changed": 0, "attendance_changed": 0, ' +
    '"errors": []}], "unsupported": []}\n');
}));

test("the JSON document carries events and summary", withCli(remoteClass, async cli => {
  const result = await cli.run("watch", ["--once", "--json", "--bodies"]);

  const document = JSON.parse(result.out);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal(document.type, "sync");
  assert.equal(document.status, "changes");
  assert.deepEqual(document.events.map((event: { title: string }) => event.title), ["Aula remota"]);
}));

test("the loop banner goes to stderr in machine modes, and Ctrl-C stops it", withCli(remoteClass, async cli => {
  let interrupt = () => {};
  const interrupted = new Promise<void>(resolve => { interrupt = resolve; });

  const result = await cli.run("watch", ["--jsonl", "--interval", "30m"], {
    interrupted,
    sleep: () => {
      interrupt();
      return new Promise(() => {});
    },
  });

  assert.equal(result.code, 0);
  assert.equal(result.err, "watching: sync every 1800s (Ctrl-C to stop)\n\nstopped\n");
  assert.deepEqual(jsonl(result.out).map(event => event.type), ["news", "sync"]);
}));

test("human mode prints the banner and the stop notice on stdout", withCli(remoteClass, async cli => {
  let interrupt = () => {};
  const interrupted = new Promise<void>(resolve => { interrupt = resolve; });

  const result = await cli.run("watch", [], { interrupted, sleep: () => { interrupt(); return new Promise(() => {}); } });

  assert.equal(result.err, "");
  assert.ok(result.out.startsWith("watching: sync every 900s (Ctrl-C to stop)\n[12:05:09] 1 change(s)\n"));
  assert.ok(result.out.endsWith("\n\nstopped\n"));
}));

test("--json without --once is rejected", withCli(remoteClass, async cli => {
  const result = await cli.run("watch", ["--json"]);

  assert.equal(result.code, 2);
  assert.equal(result.out, "");
  assert.ok(result.err.includes("--jsonl"));
}));

test("human output still lists new items", withCli(remoteClass, async cli => {
  const result = await cli.run("watch", ["--once"]);

  assert.equal(result.out, `[12:05:09] 1 change(s)\n  news new [13/09/2026 21:58] ${REMOTE_CODE} Aula remota\n`);
}));

test("human output names failures with their stage and class", withCli(fake => {
  remoteClass(fake);
  fake.addClass("900002", "TEST0002", "news_changed_markup.html");
}, async cli => {
  const result = await cli.run("watch", ["--once"]);

  assert.equal(result.out, "[12:05:09] FAILED\n" +
    "  news new [13/09/2026 21:58] TEST0001 Aula remota\n" +
    "  error (parse) TEST0002: news panel has no recognizable rows and no empty-panel notice (class 900002)\n");
  assert.equal((await cli.run("watch", ["--once", "--baseline"])).out, "[12:05:09] FAILED\n  error (parse) TEST0002: news panel has no recognizable rows and no empty-panel notice (class 900002)\n");
}));

test("human output for baseline and no changes", withCli(remoteClass, async cli => {
  assert.equal((await cli.run("watch", ["--once", "--baseline"])).out, "[12:05:09] baseline recorded; later runs report only changes\n");
  assert.equal((await cli.run("watch", ["--once"])).out, "[12:05:09] no changes\n");
}));

for (const [raw, seconds] of [["900", 900], ["45s", 45], ["30m", 1800], ["1h", 3600], [" 2M ", 120]] as const) {
  test(`the interval accepts ${JSON.stringify(raw)}`, () => {
    assert.equal(parseInterval(raw), seconds);
  });
}

for (const raw of ["0", "-5", "5d", "abc", ""]) {
  test(`the interval rejects ${JSON.stringify(raw)}`, () => {
    assert.throws(() => parseInterval(raw), new UsageError(`argument --interval: invalid interval '${raw}' (use e.g. 900, 45s, 30m, 1h)`));
  });
}

test("--json and --jsonl are mutually exclusive", () => {
  assert.throws(() => validateWatchValues({ json: true, jsonl: true }), new UsageError("argument --jsonl: not allowed with argument --json"));
});

test("sync --json keeps the old keys and adds class summaries", withCli(remoteClass, async cli => {
  const result = await cli.run("sync", ["--json"]);

  const payload = JSON.parse(result.out);
  assert.equal(result.code, 0);
  assert.deepEqual(Object.keys(payload), [
    "ok", "error", "classes", "grade_rows", "new_news", "new_materials", "grade_updates",
    "new_deadlines", "attendance_updates", "error_stage", "class_summaries", "unsupported",
  ]);
  assert.equal(payload.error_stage, null);
  assert.equal(payload.class_summaries[0].news_new, 1);
}));

test("sync text output lists the new items; a failure goes to stderr", withCli(remoteClass, async cli => {
  const ok = await cli.run("sync", []);
  assert.equal(ok.out, "synced 1 classes, 0 grade rows — 1 new news, 0 new deadlines\n  news + [13/09/2026 21:58] Aula remota\n");

  cli.fake.failure = new LoginRejectedError("login failed: SIGAA rejected the credentials");
  const failed = await cli.run("sync", []);
  assert.deepEqual([failed.code, failed.out, failed.err], [1, "", "sync failed (auth): login failed: SIGAA rejected the credentials\n"]);
  const failedJson = await cli.run("sync", ["--json"]);
  assert.equal(failedJson.code, 1);
  assert.equal(JSON.parse(failedJson.out).error_stage, "auth");
}));

test("sync --json names the skipped features", async () => {
  const store = new TempStore();
  const restore = installPartialInstitution();
  try {
    let out = "";
    const code = await syncCommand({
      settings: fakeSettings(store.path, { institution: "ufg" }),
      values: { json: true },
      out: text => { out += text; },
      err: () => {},
      runSync: (given, fetchBodies) => sync(given, fetchBodies, { clientFactory: partialClient([]) }),
    });
    const payload = JSON.parse(out);
    assert.equal(code, 0);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.unsupported, ["grades", "plan", "activity_topics", "task_list", "attendance", "participants"]);
  } finally {
    restore();
    store.dispose();
  }
});
