/**
 * The watcher: deterministic events, idempotence, and failures that never look
 * quiet. Ports the service-level tests of tests/test_watch.py and the watch
 * tests of tests/test_class_activities.py and tests/test_sync_capabilities.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  LoginRejectedError,
  MissingCredentialsError,
  NavigationError,
  STAGE_AUTH,
  STAGE_NETWORK,
  STAGE_PARSE,
  UnrecognizedPageError,
  UnsafeUrlError,
} from "../../packages/core/src/domain/errors.js";
import { ConnectError, ReadTimeout } from "../../packages/sigaa-client/src/http/client.js";
import { parseTurmaGrades } from "../../packages/sigaa-client/src/parsers/grades.js";
import { sync, type SyncSettings } from "../../packages/sigaa-client/src/services/sync.js";
import {
  classSummaries,
  runOnce,
  STATUS_BASELINE,
  STATUS_CHANGES,
  STATUS_FAILED,
  STATUS_NO_CHANGES,
  type WatchRun,
} from "../../packages/sigaa-client/src/services/watch.js";
import { FakeSigaa, fakeSettings, installPartialInstitution, partialClient, TempStore } from "../support/fake-sigaa.js";
import { readFixture } from "../support/parser-parity.js";

const REMOTE_ID = "900001";
const REMOTE_CODE = "TEST0001";
const OTHER_ID = "900002";
const OTHER_CODE = "TEST0002";
const REMOTE_NEWS_ID = "90000001";
const FIXED_NOW = new Date(Date.UTC(2026, 8, 14, 1, 40));

interface Harness {
  fake: FakeSigaa;
  store: TempStore;
  settings: SyncSettings;
  run(options?: { fetchBodies?: boolean; baseline?: boolean }): Promise<WatchRun>;
}

function remoteClass(fake: FakeSigaa): void {
  fake.addClass(REMOTE_ID, REMOTE_CODE, "news_remote_class.html");
  fake.bodies.set(REMOTE_NEWS_ID, readFixture("news_remote_class_body.html"));
}

function harness(setup: (fake: FakeSigaa) => void, check: (h: Harness) => Promise<void>, settingsOverride?: Partial<SyncSettings>) {
  return async () => {
    const store = new TempStore();
    const fake = new FakeSigaa();
    setup(fake);
    const settings = { ...fakeSettings(store.path), ...settingsOverride };
    const runner = (given: SyncSettings, fetchBodies: boolean) => sync(given, fetchBodies, { clientFactory: fake.factory });
    try {
      await check({
        fake,
        store,
        settings,
        run: (options = {}) => runOnce(settings, { ...options, now: () => FIXED_NOW, runner }),
      });
    } finally {
      store.dispose();
    }
  };
}

const CLEAN_SUMMARY = {
  class_id: REMOTE_ID, class_code: REMOTE_CODE,
  news_found: 1, news_new: 1, materials_new: 0, deadlines_new: 0,
  grades_changed: 0, attendance_changed: 0, errors: [],
};

// --- new announcements -----------------------------------------------------

test("the first run emits the remote class announcement", harness(remoteClass, async ({ run }) => {
  const result = await run({ fetchBodies: true });

  assert.equal(result.status, STATUS_CHANGES);
  assert.deepEqual(result.events, [{
    type: "news",
    status: "new",
    class_id: REMOTE_ID,
    class_code: REMOTE_CODE,
    item_id: REMOTE_NEWS_ID,
    title: "Aula remota",
    published_at: "13/09/2026 21:58",
    body: result.events[0].body,
    url: "https://meet.google.com/aaa-bbbb-ccc",
    detected_at: "2026-09-14T01:40:00+00:00",
  }]);
  assert.deepEqual(Object.keys(result.events[0]), [
    "type", "status", "class_id", "class_code", "item_id", "title", "published_at", "body", "url", "detected_at",
  ]);
  assert.ok(String(result.events[0].body).includes("será remota"));
  assert.deepEqual(result.classes, [CLEAN_SUMMARY]);
  assert.equal(result.failed, false);
}));

test("a repeated unchanged run emits no_changes", harness(remoteClass, async ({ run }) => {
  await run();

  const result = await run();

  assert.equal(result.status, STATUS_NO_CHANGES);
  assert.deepEqual(result.events, []);
  assert.equal(result.classes[0].news_found, 1);
  assert.equal(result.classes[0].news_new, 0);
}));

test("unchanged runs serialize to identical documents", harness(remoteClass, async ({ run }) => {
  await run();

  const second = JSON.stringify((await run()).document());
  const third = JSON.stringify((await run()).document());

  assert.equal(second, third);
  assert.equal(JSON.parse(second).status, "no_changes");
}));

test("only the newly added announcement is emitted", harness(remoteClass, async ({ fake, run }) => {
  await run();
  const page = fake.pages.get(REMOTE_ID) as string;
  fake.pages.set(REMOTE_ID, page.replace("<br>\n\n    </div></div>", `<br>
				15/09/2026 10:00<br>
				<i>Material da aula remota </i> <br>
<form id="row2" name="row2" method="post" action="/sigaa/ava/index.jsf">
				<input type="hidden" name="id" value="90000002"/>
</form>
    </div></div>`));

  const result = await run();

  assert.equal(result.status, STATUS_CHANGES);
  assert.deepEqual(result.events.map(event => [event.item_id, event.status, event.title]), [
    ["90000002", "new", "Material da aula remota"],
  ]);
}));

test("a retitled announcement is reported as changed", harness(remoteClass, async ({ store, run }) => {
  await run();
  const db = new DatabaseSync(store.path);
  db.prepare("UPDATE news SET title = 'Aula remota (link novo)' WHERE id = ?").run(REMOTE_NEWS_ID);
  db.close();

  const result = await run();

  assert.deepEqual(result.events.map(event => [event.item_id, event.status]), [[REMOTE_NEWS_ID, "changed"]]);
}));

test("items synced by another client are still emitted once", harness(remoteClass, async ({ fake, settings, run }) => {
  // The MCP server or `sigaa sync` may store a news item before the watcher runs.
  await sync(settings, false, { clientFactory: fake.factory });

  const first = await run();
  const second = await run();

  assert.deepEqual(first.events.map(event => event.item_id), [REMOTE_NEWS_ID]);
  assert.equal(second.status, STATUS_NO_CHANGES);
}));

test("a baseline records existing items without emitting them", harness(remoteClass, async ({ run }) => {
  const baseline = await run({ baseline: true });
  const after = await run();

  assert.equal(baseline.status, STATUS_BASELINE);
  assert.deepEqual(baseline.events, []);
  assert.deepEqual(baseline.classes, [CLEAN_SUMMARY]);
  assert.equal(after.status, STATUS_NO_CHANGES);
}));

test("the watcher does not consume the whatsnew feed", harness(remoteClass, async ({ store, run }) => {
  await run();

  assert.deepEqual(store.read(repo => repo.getNews({ unread_only: true })).map(item => item.id), [REMOTE_NEWS_ID]);
  assert.equal(store.read(repo => repo.lastSync())?.ok, true);
}));

// --- failures ---------------------------------------------------------------

test("an auth failure is an error event, not no_changes", harness(remoteClass, async ({ fake, run }) => {
  fake.failure = new LoginRejectedError("login failed: SIGAA rejected the credentials");

  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  assert.equal(result.failed, true);
  assert.deepEqual(result.events, [{
    type: "error", status: "failed", stage: STAGE_AUTH,
    message: "login failed: SIGAA rejected the credentials",
    class_id: null, class_code: null,
  }]);
}));

test("a baseline run that fails is reported as failed, not baseline", harness(remoteClass, async ({ fake, store, run }) => {
  fake.failure = new LoginRejectedError("login failed");

  const result = await run({ baseline: true });

  assert.equal(result.status, STATUS_FAILED);
  assert.deepEqual(store.read(repo => [...repo.watchFingerprints()]), []);
}));

test("a blocked redirect is a network error naming the hop", harness(remoteClass, async ({ fake, run }) => {
  fake.failure = new UnsafeUrlError("http", "sigaa.ufpb.br", null, "is not HTTPS");

  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  assert.equal(result.events[0].stage, STAGE_NETWORK);
  assert.ok(String(result.events[0].message).includes("http://sigaa.ufpb.br"));
}));

test("missing credentials are an auth error", harness(() => {}, async ({ run }) => {
  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  assert.equal(result.events[0].stage, STAGE_AUTH);
  assert.ok(String(result.events[0].message).startsWith("missing credentials"));
}, {
  requireCredentials: () => {
    throw new MissingCredentialsError("missing credentials: no SIGAA account configured (run `sigaa login`, or set SIGAA_USER)");
  },
}));

test("a network failure is a network error", harness(remoteClass, async ({ fake, run }) => {
  fake.failure = new ConnectError("[Errno 8] nodename nor servname provided, or not known");

  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  assert.equal(result.events[0].stage, STAGE_NETWORK);
}));

test("a parser failure is reported per class while other classes still sync", harness(fake => {
  remoteClass(fake);
  fake.addClass(OTHER_ID, OTHER_CODE, "news_changed_markup.html");
}, async ({ run }) => {
  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  const [news, error] = result.events;
  assert.deepEqual([news.type, news.item_id], ["news", REMOTE_NEWS_ID]);
  assert.equal(error.type, "error");
  assert.equal(error.stage, STAGE_PARSE);
  assert.deepEqual([error.class_id, error.class_code], [OTHER_ID, OTHER_CODE]);
  const summary = new Map(result.classes.map(item => [item.class_id, item]));
  assert.equal(summary.get(OTHER_ID)?.errors[0].stage, STAGE_PARSE);
  assert.deepEqual(summary.get(REMOTE_ID)?.errors, []);
}));

test("a persistent parser failure never turns into no_changes", harness(fake => {
  fake.addClass(REMOTE_ID, REMOTE_CODE, "news_panel_missing.html");
}, async ({ run }) => {
  const statuses = [];
  for (let index = 0; index < 3; index++) statuses.push((await run()).status);

  assert.deepEqual(statuses, [STATUS_FAILED, STATUS_FAILED, STATUS_FAILED]);
}));

test("a declared empty class is no_changes", harness(fake => {
  fake.addClass(REMOTE_ID, REMOTE_CODE, "news_empty.html");
}, async ({ run }) => {
  const result = await run();

  assert.equal(result.status, STATUS_NO_CHANGES);
  assert.equal(result.classes[0].news_found, 0);
}));

test("a class without posted grades keeps the run ok", harness(fake => {
  fake.addClass(REMOTE_ID, REMOTE_CODE, "turma_grades_not_posted.html");
  fake.overrides.getTurmaGrades = ((target: { id_turma: string }, html: string) => parseTurmaGrades(html, target.id_turma)) as never;
}, async ({ fake, settings, run }) => {
  const result = await sync(settings, false, { clientFactory: fake.factory });
  const watched = await run();

  assert.ok(result.ok, result.error ?? "");
  assert.ok(result.classes.every(item => !item.errors.length));
  assert.equal(watched.status, STATUS_NO_CHANGES);
}));

test("a failed sync is recorded in the sync log", harness(remoteClass, async ({ fake, store, run }) => {
  fake.failure = new ReadTimeout("The read operation timed out");

  await run();

  const last = store.read(repo => repo.lastSync());
  assert.equal(last?.ok, false);
  assert.equal(last?.detail, "The read operation timed out");
}));

for (const method of ["getTurmaGrades", "getAttendance", "getCoursePlan", "listProfessors", "listMaterials"] as const) {
  test(`a class ${method} parse failure fails the watch`, harness(fake => {
    remoteClass(fake);
    fake.overrides[method] = (() => { throw new UnrecognizedPageError(method, {}); }) as never;
  }, async ({ run }) => {
    const result = await run();

    assert.equal(result.status, "failed");
    assert.ok(result.events.some(event => event.type === "error"));
  }));
}

test("a class network failure keeps the network stage", harness(fake => {
  remoteClass(fake);
  fake.overrides.getAttendance = (() => { throw new ReadTimeout("timeout"); }) as never;
}, async ({ run }) => {
  const result = await run();

  assert.equal(result.status, "failed");
  assert.ok(result.events.some(event => event.stage === "network"));
}));

test("a missing class menu item fails the class loudly", harness(fake => {
  remoteClass(fake);
  // Before the stack a missing "Ver Notas" was swallowed as "no grades". Whether
  // some UFPB classes legitimately lack a menu item is still open, so until
  // then it is recorded against the class and fails the run.
  fake.overrides.getTurmaGrades = (() => { throw new NavigationError("turma menu item not found: 'Ver Notas'"); }) as never;
}, async ({ run }) => {
  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  const error = result.events.find(event => event.type === "error");
  assert.equal(error?.stage, STAGE_PARSE);
  assert.equal(error?.class_id, REMOTE_ID);
  assert.ok(String(error?.message).includes("grades: turma menu item not found: 'Ver Notas'"));
}));

// --- class activities (tests/test_class_activities.py) ----------------------

const ACTIVITY_TURMA = "377491";
const CLASS_CODE = "DINF00054";
const TOPIC_TITLE = "ATIVIDADE REMOTA -- Atividade 02 :: HQ de exemplo";
const TOPIC_DEADLINE_ID = "topico:377491:atividade-remota-atividade-02-hq-de-exemplo";

test("unparseable topics surface as a watch error", harness(fake => {
  fake.addClass(ACTIVITY_TURMA, CLASS_CODE, "turma_topicos.html");
  fake.pages.set(ACTIVITY_TURMA, (fake.pages.get(ACTIVITY_TURMA) as string).replaceAll('class="titulo"', 'class="cabecalho"'));
}, async ({ run }) => {
  const result = await run();

  assert.equal(result.status, STATUS_FAILED);
  const errors = result.events.filter(event => event.type === "error");
  assert.equal(errors.length, 1);
  assert.deepEqual([errors[0].stage, errors[0].class_id], [STAGE_PARSE, ACTIVITY_TURMA]);
}));

test("watch reports the activity once the teacher posts it", harness(fake => {
  fake.addClass(ACTIVITY_TURMA, CLASS_CODE, "news_empty.html");
}, async ({ fake, run }) => {
  const before = await run();
  fake.pages.set(ACTIVITY_TURMA, readFixture("turma_topicos.html"));

  const result = await run();

  assert.equal(before.status, STATUS_NO_CHANGES);
  assert.equal(result.status, STATUS_CHANGES);
  const deadlines = result.events.filter(event => event.type === "deadline");
  assert.equal(deadlines.length, 1);
  const [event] = deadlines;
  assert.deepEqual([event.item_id, event.class_code, event.kind, event.title], [TOPIC_DEADLINE_ID, CLASS_CODE, "atividade", TOPIC_TITLE]);
  assert.deepEqual(Object.keys(event), [
    "type", "status", "class_id", "class_code", "item_id", "title", "published_at", "body", "url", "kind", "due", "detected_at",
  ]);
}));

// --- capability gaps (tests/test_sync_capabilities.py) ----------------------

test("the watch summary names the skipped features", async () => {
  const store = new TempStore();
  const restore = installPartialInstitution();
  try {
    const settings = fakeSettings(store.path, { institution: "ufg" });
    const runner = (given: SyncSettings, fetchBodies: boolean) => sync(given, fetchBodies, { clientFactory: partialClient([]) });

    await runOnce(settings, { baseline: true, runner });
    const result = await runOnce(settings, { runner });

    const skipped = ["grades", "plan", "activity_topics", "task_list", "attendance", "participants"];
    assert.equal(result.status, STATUS_NO_CHANGES);
    assert.deepEqual(result.summaryEvent().unsupported, skipped);
    assert.deepEqual(result.document().unsupported, skipped);
    assert.deepEqual(Object.keys(result.document()), ["type", "status", "event_count", "classes", "unsupported", "events"]);
  } finally {
    restore();
    store.dispose();
  }
});

// --- event order and class summaries ---------------------------------------

test("events come in type order, then class, then item; class summaries by class id", async () => {
  const store = new TempStore();
  try {
    const repo = store.repo();
    try {
      repo.upsertTurma({ id_turma: "2", name: "B", code: "B1", room: null, schedule_raw: null, semester: null });
      repo.upsertTurma({ id_turma: "1", name: "A", code: null, room: null, schedule_raw: null, semester: null });
      repo.insertMaterial({ id: "m1", id_turma: "1", topic: "T", title: "Slides", kind: "file", url: null });
      repo.insertNews({ id: "n2", id_turma: "2", date: "02/01/2026", title: "Second", body: "see http://x.example/a) now" });
      repo.insertNews({ id: "n1", id_turma: "2", date: "01/01/2026", title: "First", body: null });
      repo.upsertDeadline({ id: "d1", id_turma: null, kind: "prova", title: "Prova", date: "03/01/2026", detail: "x", body: null });
      repo.upsertTurmaGrade({ id_turma: "1", units: ["7,0"], exam: null, result: null, absences: "2", status: null, assessments: [] });
      repo.upsertAttendance({ id_turma: "2", records: [{ date: "01/01/2026", status: "Presente", justified: false }], total_absences: 0, justified_absences: 0, max_absences: 16 });
    } finally {
      repo.close();
    }
    const runner = async () => ({
      ...(await import("../../packages/sigaa-client/src/services/sync.js")).newSyncResult(),
      classes: [
        { id_turma: "2", code: "B1", news_found: 0, news_new: 0, materials_new: 0, deadlines_new: 0, grades_changed: 0, attendance_changed: 0, errors: [] },
        { id_turma: "1", code: null, news_found: 0, news_new: 0, materials_new: 0, deadlines_new: 0, grades_changed: 0, attendance_changed: 0, errors: [] },
      ],
    });

    const result = await runOnce(fakeSettings(store.path), { now: () => FIXED_NOW, runner });

    assert.deepEqual(result.events.map(event => [event.type, event.class_id, event.item_id]), [
      ["news", "2", "n1"], ["news", "2", "n2"], ["deadline", null, "d1"], ["attendance", "2", "2"], ["grade", "1", "1"], ["material", "1", "m1"],
    ]);
    assert.equal(result.events[1].url, "http://x.example/a");
    assert.equal(result.events[2].class_code, null);
    assert.deepEqual(result.events[4], {
      type: "grade", status: "new", class_id: "1", class_code: null, item_id: "1", title: "grade",
      published_at: null, body: null, url: null,
      units: ["7,0"], exam: null, result: null, absences: "2", grade_status: null,
      detected_at: "2026-09-14T01:40:00+00:00",
    });
    assert.deepEqual(result.events[3], {
      type: "attendance", status: "new", class_id: "2", class_code: "B1", item_id: "2", title: "attendance",
      published_at: null, body: null, url: null,
      total_absences: 0, justified_absences: 0, max_absences: 16, record_count: 1,
      detected_at: "2026-09-14T01:40:00+00:00",
    });
    assert.deepEqual(result.classes.map(item => item.class_id), ["1", "2"]);
    assert.deepEqual(classSummaries(await runner()).map(item => item.class_id), ["1", "2"]);
  } finally {
    store.dispose();
  }
});

test("a fingerprint is Python's sorted, non-ASCII json.dumps of the watched values", harness(remoteClass, async ({ store, run }) => {
  await run();

  const fingerprints = store.read(repo => repo.watchFingerprints());
  assert.equal(fingerprints.get(`news:${REMOTE_NEWS_ID}`), '["13/09/2026 21:58", "Aula remota"]');
}));
