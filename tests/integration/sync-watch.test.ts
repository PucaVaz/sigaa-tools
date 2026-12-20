/**
 * `sigaa sync`, `sigaa watch` and `sigaa_sync` against the loopback mock UFPB:
 * the Python reference and the TypeScript build run the same scenario, each
 * against its own mock and store, and must agree byte for byte on stdout,
 * stderr and exit status, on the requests sent, and on the resulting store
 * (is_new, watch_state, sync_run and every synced row, clock columns aside).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { AVA_PATH, requestTo } from "../mock-ufpb/server.js";
import { referencePython } from "../support/reference-python.js";
import { runScenario, type SideOutcome, type SyncScenario } from "../support/sync-parity.js";

const python = referencePython();
const skip = python ? false : "set SIGAA_REFERENCE_PYTHON to run the Python reference";
const ONE_SESSION = { SIGAA_SYNC_SESSIONS: "1" };
const avaPost = requestTo("POST", AVA_PATH);
const cli = (...args: string[]) => ({ kind: "cli" as const, args });
const sigaaSync = (args: Record<string, unknown> = {}) => ({ tool: "sigaa_sync", arguments: args });

interface CheckedScenario extends SyncScenario {
  /** What the scenario claims to exercise, checked on the TypeScript side. */
  check?: (outcome: SideOutcome) => void;
}

function stdoutJson(outcome: SideOutcome, step: number) {
  return JSON.parse((outcome.outputs[step] as { stdout: string }).stdout);
}

function status(outcome: SideOutcome, step: number): number {
  return (outcome.outputs[step] as { status: number }).status;
}

const SCENARIOS: CheckedScenario[] = [
  {
    name: "first run baseline, then no_changes",
    env: ONE_SESSION,
    compareRequests: true,
    check: outcome => assert.deepEqual([0, 1, 2].map(step => status(outcome, step)), [0, 0, 0]) ,
    steps: [cli("watch", "--once", "--baseline", "--json"), cli("watch", "--once", "--json"), cli("watch", "--once", "--jsonl"), cli("watch", "--once")],
  },
  {
    name: "first run reports every item, the watcher leaves whatsnew alone",
    env: ONE_SESSION,
    compareRequests: true,
    steps: [cli("watch", "--once", "--json"), cli("watch", "--once", "--json"), cli("whatsnew", "--json")],
  },
  {
    name: "a newly posted announcement is the only change",
    env: ONE_SESSION,
    mock: { emptyNews: true },
    compareRequests: true,
    check: outcome => {
      const second = (outcome.outputs[1] as { stdout: string }).stdout.split("\n").filter(Boolean).map(line => JSON.parse(line));
      assert.deepEqual(second.map(event => [event.type, event.status]), [["news", "new"], ["news", "new"], ["news", "new"], ["sync", "changes"]]);
    },
    steps: [
      cli("watch", "--once", "--jsonl"),
      { kind: "update", changes: { pages: { news: null } } },
      cli("watch", "--once", "--jsonl"),
      cli("watch", "--once"),
    ],
  },
  {
    name: "--bodies fetches the bodies of new announcements",
    env: ONE_SESSION,
    compareRequests: true,
    steps: [cli("watch", "--once", "--jsonl", "--bodies"), cli("sync", "--bodies", "--json")],
  },
  {
    name: "sync text and JSON output",
    env: ONE_SESSION,
    compareRequests: true,
    steps: [cli("sync"), cli("sync", "--json"), cli("sync")],
  },
  {
    name: "a rejected login is an auth error and a failed run",
    env: ONE_SESSION,
    mock: { rejectLogin: true },
    compareRequests: true,
    check: outcome => {
      assert.equal(stdoutJson(outcome, 0).status, "failed");
      assert.equal(stdoutJson(outcome, 0).events[0].stage, "auth");
      assert.deepEqual([0, 1, 2, 3, 4, 5].map(step => status(outcome, step)), [0, 1, 1, 0, 1, 1]);
    },
    steps: [
      cli("watch", "--once", "--json"),
      cli("watch", "--once", "--jsonl", "--fail-on-error"),
      cli("watch", "--once", "--fail-on-error"),
      cli("watch", "--once", "--baseline", "--json"),
      cli("sync"),
      cli("sync", "--json"),
    ],
  },
  {
    name: "an HTTP 500 on a class postback is a network error, the POST is not resent",
    env: ONE_SESSION,
    mock: { faults: [{ match: avaPost, kind: "500" }] },
    compareRequests: true,
    check: outcome => {
      assert.equal(stdoutJson(outcome, 0).status, "failed");
      assert.equal(stdoutJson(outcome, 0).events.find((event: { type: string }) => event.type === "error").stage, "network");
      assert.equal(status(outcome, 0), 1);
    },
    steps: [cli("watch", "--once", "--json", "--fail-on-error"), cli("watch", "--once", "--json")],
  },
  {
    name: "a dropped class postback is a network error, the POST is not resent",
    env: ONE_SESSION,
    mock: { faults: [{ match: avaPost, kind: "drop", times: 3 }] },
    compareRequests: true,
    check: outcome => {
      assert.equal(stdoutJson(outcome, 0).error_stage, "network");
      assert.equal(status(outcome, 0), 1);
    },
    steps: [cli("sync", "--json"), cli("sync")],
  },
  {
    name: "changed markup is a parse error and never no_changes",
    env: ONE_SESSION,
    mock: { changedMarkup: true },
    compareRequests: true,
    check: outcome => {
      assert.equal(stdoutJson(outcome, 0).status, "failed");
      assert.ok(stdoutJson(outcome, 0).events.some((event: { stage?: string }) => event.stage === "parse"));
      assert.equal(status(outcome, 1), 1);
    },
    steps: [cli("watch", "--once", "--json"), cli("watch", "--once", "--jsonl", "--fail-on-error"), cli("watch", "--once"), cli("sync", "--json")],
  },
  {
    name: "an empty news panel with its notice is no error",
    env: ONE_SESSION,
    mock: { emptyNews: true },
    compareRequests: true,
    check: outcome => {
      assert.equal(stdoutJson(outcome, 0).status, "changes");
      assert.equal(stdoutJson(outcome, 1).status, "no_changes");
    },
    steps: [cli("watch", "--once", "--json", "--fail-on-error"), cli("watch", "--once", "--json", "--fail-on-error")],
  },
  {
    name: "a session that expires mid-sync logs in again",
    env: ONE_SESSION,
    mock: { expireAfter: 8 },
    compareRequests: true,
    check: outcome => {
      assert.equal(outcome.logins, 2);
      assert.equal(stdoutJson(outcome, 0).ok, true);
    },
    steps: [cli("sync", "--json")],
  },
  {
    name: "a session that expires to the public area logs in again",
    env: ONE_SESSION,
    mock: { expireAfter: 12, expiredResponse: "public" },
    compareRequests: true,
    check: outcome => {
      assert.equal(outcome.logins, 2);
      assert.equal(stdoutJson(outcome, 0).status, "changes");
    },
    steps: [cli("watch", "--once", "--json")],
  },
  {
    name: "parallel sessions merge in portal order",
    mock: { perSessionTurma: true },
    check: outcome => {
      // Two classes: two logins per run.
      assert.equal(outcome.logins, 4);
      assert.equal(stdoutJson(outcome, 0).ok, true);
    },
    steps: [cli("sync", "--json"), cli("watch", "--once", "--json")],
  },
  {
    name: "ufcg declares no synced feature (no credentials, nothing fetched)",
    env: { SIGAA_INSTITUTION: "ufcg", SIGAA_PASS: null },
    compareRequests: true,
    check: outcome => {
      assert.deepEqual(outcome.requests, []);
      assert.equal(stdoutJson(outcome, 0).unsupported.length, 8);
    },
    steps: [cli("sync", "--json"), cli("sync"), cli("watch", "--once", "--json"), cli("watch", "--once", "--fail-on-error")],
  },
  {
    name: "ufg names its unsupported features (no session, nothing fetched)",
    env: { SIGAA_INSTITUTION: "ufg" },
    compareRequests: true,
    check: outcome => assert.deepEqual(outcome.requests, []),
    steps: [cli("sync", "--json"), cli("watch", "--once", "--jsonl")],
  },
  {
    name: "missing credentials are an auth error",
    env: { SIGAA_USER: null, SIGAA_PASS: null },
    compareRequests: true,
    steps: [cli("watch", "--once", "--json", "--fail-on-error"), cli("sync")],
  },
  {
    name: "usage errors",
    steps: [cli("watch", "--json"), cli("watch", "--once", "--interval", "5d"), cli("watch", "--once", "--json", "--jsonl")],
  },
  {
    name: "MCP sigaa_sync",
    env: ONE_SESSION,
    compareRequests: true,
    steps: [{ kind: "mcp", calls: [sigaaSync(), sigaaSync({ fetch_bodies: true })] }],
  },
  {
    name: "MCP sigaa_sync after a rejected login",
    env: ONE_SESSION,
    mock: { rejectLogin: true },
    steps: [{ kind: "mcp", calls: [sigaaSync()] }],
  },
];

// argparse and the TypeScript parser word usage errors differently; only the
// exit status of those is compared.
const USAGE_ERROR_SCENARIO = "usage errors";

function compare(name: string, reference: SideOutcome, candidate: SideOutcome, scenario: SyncScenario): void {
  if (scenario.name === USAGE_ERROR_SCENARIO) {
    const statuses = (outcome: SideOutcome) => outcome.outputs.map(output => (output as { status: number }).status);
    assert.deepEqual(statuses(candidate), statuses(reference), `${name}: exit statuses`);
    return;
  }
  reference.outputs.forEach((output, index) => {
    assert.deepEqual(candidate.outputs[index], output, `${name}: step ${index + 1}`);
  });
  if (scenario.compareRequests) assert.deepEqual(candidate.requests, reference.requests, `${name}: requests`);
  assert.equal(candidate.logins, reference.logins, `${name}: logins`);
  assert.equal(candidate.rejectedLogins, reference.rejectedLogins, `${name}: rejected logins`);
  for (const table of Object.keys(reference.store)) {
    assert.deepEqual(candidate.store[table], reference.store[table], `${name}: store table ${table}`);
  }
}

for (const scenario of SCENARIOS) {
  test(`sync/watch parity: ${scenario.name}`, { skip }, async () => {
    const { python: reference, typescript: candidate } = await runScenario(python as string, scenario);
    compare(scenario.name, reference, candidate, scenario);
    scenario.check?.(candidate);
  });
}
