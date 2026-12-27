/**
 * The sync service: parallel sessions, capability gating, staged class errors,
 * derived deadline ids and class activities. Ports tests/test_parallel_sync.py,
 * tests/test_sync_capabilities.py, tests/test_plan_deadlines.py and the sync
 * half of tests/test_class_activities.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Capability } from "../../packages/core/src/domain/capabilities.js";
import { LoginRejectedError, NavigationError, STAGE_AUTH, STAGE_NETWORK, STAGE_PARSE } from "../../packages/core/src/domain/errors.js";
import type { CoursePlan, Turma } from "../../packages/core/src/domain/models.js";
import { MAX_SYNC_SESSIONS } from "../../packages/credentials/src/settings.js";
import { ReadTimeout } from "../../packages/sigaa-client/src/http/client.js";
import { parseCoursePlan } from "../../packages/sigaa-client/src/parsers/plano.js";
import {
  derivedDeadlineId,
  newSyncResult,
  PLAN_SOURCE,
  slug,
  sync,
  syncTurma,
  syncTurmaPlan,
  type SyncClient,
} from "../../packages/sigaa-client/src/services/sync.js";
import {
  deadline,
  FakeSigaa,
  fakeSettings,
  generatedPassword,
  installPartialInstitution,
  newsItem,
  partialClient,
  student,
  TempStore,
  TEST_USERNAME,
  turma,
} from "../support/fake-sigaa.js";
import { readFixture } from "../support/parser-parity.js";

function withStore(run: (store: TempStore) => Promise<void> | void) {
  return async () => {
    const store = new TempStore();
    try {
      await run(store);
    } finally {
      store.dispose();
    }
  };
}

// --- parallel sessions (tests/test_parallel_sync.py) ------------------------

const CODES = ["GDSCO0055", "1107202", "DINF00051", "GDLPL0063", "DSCO00021", "DSCO00022", "DINF00054"];
const TURMAS = CODES.map((code, index) => turma(String(379201 + index), `TURMA ${code}`, code));
const OVERLAP_WAIT_MS = 5000;

/** Resolves once `parties` callers are waiting; rejects after a timeout, like threading.Barrier. */
class Barrier {
  private waiting = 0;
  private release!: () => void;
  private readonly opened = new Promise<void>(resolve => { this.release = resolve; });

  constructor(private readonly parties: number) {}

  wait(timeoutMs: number): Promise<void> {
    if (++this.waiting >= this.parties) this.release();
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("barrier broken")), timeoutMs);
    });
    return Promise.race([this.opened, timeout]).finally(() => clearTimeout(timer));
  }
}

/** test_parallel_sync._Sigaa: every client is a separate login with its own turma log. */
class ParallelSigaa {
  logins: ParallelClient[] = [];
  failingLogin: number | null = null;
  unreadableCode: string | null = null;
  overlap: Barrier | null = null;
  portalFor: (client: ParallelClient) => Turma[] = () => [...this.turmas];

  constructor(readonly turmas: Turma[] = TURMAS) {}

  readonly factory = (): SyncClient => {
    const client = new ParallelClient(this);
    if (this.failingLogin === client.number) {
      throw new LoginRejectedError("login failed: SIGAA rejected the credentials");
    }
    return client;
  };

  enteredBySession(): string[][] {
    return this.logins.map(client => client.entered);
  }
}

class ParallelClient implements SyncClient {
  readonly entered: string[] = [];
  readonly number: number;

  constructor(private readonly sigaa: ParallelSigaa) {
    sigaa.logins.push(this);
    this.number = sigaa.logins.length;
  }

  async getStudent() { return student(); }
  async listTurmas() { return this.sigaa.portalFor(this); }
  async listDeadlines() { return []; }
  async getGrades() { return []; }

  async enterTurma(target: Turma) {
    if (this.sigaa.overlap !== null && !this.entered.length) await this.sigaa.overlap.wait(OVERLAP_WAIT_MS);
    this.entered.push(target.code as string);
    return `<html>${target.code}</html>`;
  }

  async listNews(target: Turma) {
    return [newsItem(`news-${target.code}`, target.id_turma, "17/11/2026", `Aviso ${target.code}`)];
  }

  async listMaterials() { return []; }
  async getTurmaGrades() { return null; }
  async getCoursePlan() { return null; }
  async listActivityTopics() { return []; }
  async listTarefas() { return []; }
  async getAttendance() { return null; }

  async listProfessors(target: Turma) {
    if (target.code === this.sigaa.unreadableCode) throw new ReadTimeout("The read operation timed out");
    return [];
  }

  async getNewsBody() { return null; }
  close() {}
}

function sortedShares(shares: string[][]): string[] {
  return shares.map(share => JSON.stringify(share)).sort();
}

test("every class gets a login of its own", withStore(async store => {
  const sigaa = new ParallelSigaa();

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  assert.ok(result.ok, result.error ?? "");
  assert.deepEqual(sortedShares(sigaa.enteredBySession()), sortedShares(CODES.map(code => [code])));
}));

test("the sessions run at the same time", withStore(async store => {
  const sigaa = new ParallelSigaa();
  sigaa.overlap = new Barrier(CODES.length);

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  // A sequential run never gathers every party at the barrier and breaks it.
  assert.ok(result.ok, result.error ?? "");
  assert.equal(sigaa.logins.length, CODES.length);
}));

test("more classes than the session cap share logins", withStore(async store => {
  const extra = [0, 1].map(index => turma(String(900000 + index), `EXTRA ${index}`, `EXTRA${index}`));
  const sigaa = new ParallelSigaa([...TURMAS, ...extra]);

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  assert.ok(result.ok, result.error ?? "");
  const shares = sigaa.enteredBySession();
  assert.equal(shares.length, MAX_SYNC_SESSIONS);
  assert.equal(shares.reduce((total, share) => total + share.length, 0), TURMAS.length + extra.length);
}));

test("the session count can be lowered", withStore(async store => {
  const sigaa = new ParallelSigaa();

  const result = await sync(fakeSettings(store.path, { syncSessions: 3 }), false, { clientFactory: sigaa.factory });

  assert.ok(result.ok, result.error ?? "");
  assert.deepEqual(sigaa.enteredBySession().map(share => share.length).sort(), [2, 2, 3]);
}));

test("results keep the portal order whatever finishes first", withStore(async store => {
  const result = await sync(fakeSettings(store.path), false, { clientFactory: new ParallelSigaa().factory });

  assert.deepEqual(result.classes.map(summary => summary.code), CODES);
  assert.deepEqual(result.new_items.map(item => item.id), CODES.map(code => `news-${code}`));
  assert.equal(result.turma_count, CODES.length);
}));

test("every session writes to the same store", withStore(async store => {
  await sync(fakeSettings(store.path), false, { clientFactory: new ParallelSigaa().factory });

  const stored = store.read(repo => Object.fromEntries(TURMAS.map(item => [item.code, [...repo.knownNewsIds(item.id_turma)]])));
  assert.deepEqual(stored, Object.fromEntries(CODES.map(code => [code, [`news-${code}`]])));
}));

test("a class error in either session fails the run but not the other classes", withStore(async store => {
  const sigaa = new ParallelSigaa();
  sigaa.unreadableCode = CODES[1];

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  assert.equal(result.ok, false);
  assert.equal(result.error_stage, STAGE_NETWORK);
  assert.ok(result.error?.includes(CODES[1]));
  assert.deepEqual(result.classes.filter(summary => summary.errors.length).map(summary => summary.code), [CODES[1]]);
  assert.equal(result.new_items.length, CODES.length);
}));

test("a second login that is rejected fails the run", withStore(async store => {
  const sigaa = new ParallelSigaa();
  sigaa.failingLogin = 2;

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  assert.equal(result.ok, false);
  assert.equal(result.error_stage, STAGE_AUTH);
  // Only the rejected session's class is missing from the report.
  assert.equal(result.classes.length, CODES.length - 1);
  assert.equal(result.classes[0].code, CODES[0]);
}));

test("a class missing from the second session's portal fails the run", withStore(async store => {
  const sigaa = new ParallelSigaa();
  sigaa.portalFor = client => (client.number === 1 ? [...TURMAS] : TURMAS.slice(0, 1));

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  assert.equal(result.ok, false);
  assert.equal(result.error_stage, STAGE_PARSE);
}));

test("a single class needs a single login", withStore(async store => {
  const sigaa = new ParallelSigaa(TURMAS.slice(0, 1));

  const result = await sync(fakeSettings(store.path), false, { clientFactory: sigaa.factory });

  assert.ok(result.ok, result.error ?? "");
  assert.equal(sigaa.logins.length, 1);
}));

test("the session count can be set to one", withStore(async store => {
  const sigaa = new ParallelSigaa();

  const result = await sync(fakeSettings(store.path, { syncSessions: 1 }), false, { clientFactory: sigaa.factory });

  assert.ok(result.ok, result.error ?? "");
  assert.deepEqual(sigaa.enteredBySession(), [CODES]);
}));

test("an imported browser session is never shared between sessions", withStore(async store => {
  const sigaa = new ParallelSigaa();

  const result = await sync(fakeSettings(store.path, { institution: "ufg" }), false, { clientFactory: sigaa.factory });

  assert.ok(result.ok, result.error ?? "");
  assert.deepEqual(sigaa.enteredBySession(), [CODES]);
}));

test("missing credentials fail the run at the auth stage and are logged", withStore(async store => {
  const { MissingCredentialsError } = await import("../../packages/core/src/domain/errors.js");
  const failure = new MissingCredentialsError("missing credentials: no SIGAA account configured (run `sigaa login`, or set SIGAA_USER)");

  const result = await sync(fakeSettings(store.path, { credentials: failure }), false, { clientFactory: new ParallelSigaa().factory });

  assert.equal(result.ok, false);
  assert.equal(result.error_stage, STAGE_AUTH);
  assert.equal(result.error, failure.message);
  const { started_at: _, ...last } = store.read(repo => repo.lastSync()) ?? { started_at: "" };
  assert.deepEqual(last, { new_count: 0, ok: false, detail: failure.message });
}));

// --- a given client (a hosted tenant's session-cookie client) ---------------

/** Settings whose credentials must never be read: the client is given. */
function settingsWithoutCredentials(dbPath: string) {
  return fakeSettings(dbPath, { credentials: new Error("a given client must not read the server's credentials") });
}

test("a given client syncs every class in its one session and is closed", withStore(async store => {
  const sigaa = new ParallelSigaa();
  const given = sigaa.factory();
  let closed = 0;
  given.close = () => { closed++; };

  const result = await sync(settingsWithoutCredentials(store.path), false, { client: given, clientFactory: () => {
    throw new Error("a given client must not open another session");
  } });

  assert.ok(result.ok, result.error ?? "");
  assert.deepEqual(sigaa.enteredBySession(), [CODES]);
  assert.equal(closed, 1);
  assert.equal(store.read(repo => repo.getNews()).length, CODES.length);
}));

test("a given client that fails is still closed and the failure is staged", withStore(async store => {
  const sigaa = new ParallelSigaa();
  const given = sigaa.factory();
  let closed = 0;
  given.close = () => { closed++; };
  given.getStudent = async () => { throw new LoginRejectedError("SIGAA session expired; sign in again"); };

  const result = await sync(settingsWithoutCredentials(store.path), false, { client: given });

  assert.equal(result.ok, false);
  assert.equal(result.error_stage, STAGE_AUTH);
  assert.equal(result.error, "SIGAA session expired; sign in again");
  assert.equal(closed, 1);
}));

test("a given client is closed when the store cannot be opened", async () => {
  const store = new TempStore();
  const given = new ParallelSigaa().factory();
  let closed = 0;
  given.close = () => { closed++; };
  try {
    // A directory where the database file should be.
    await assert.rejects(sync(settingsWithoutCredentials(store.dir), false, { client: given }));
    assert.equal(closed, 1);
  } finally {
    store.dispose();
  }
});

// --- capability gating (tests/test_sync_capabilities.py) --------------------

const SKIPPED = ["grades", "plan", "activity_topics", "task_list", "attendance", "participants"];

test("sync skips only what the institution does not declare", withStore(async store => {
  const restore = installPartialInstitution();
  try {
    const calls: string[] = [];

    const result = await sync(fakeSettings(store.path, { institution: "ufg" }), false, { clientFactory: partialClient(calls) });

    assert.ok(result.ok, result.error ?? "");
    // Portal deadlines come first so a class activity they already list is not stored twice.
    assert.deepEqual(calls, ["deadlines", "enter_turma", "news", "materials"]);
    assert.deepEqual(result.unsupported, SKIPPED);
  } finally {
    restore();
  }
}));

test("a full institution reports nothing unsupported", withStore(async store => {
  const result = await sync(fakeSettings(store.path), false, { clientFactory: new ParallelSigaa(TURMAS.slice(0, 1)).factory });

  assert.deepEqual(result.unsupported, []);
}));

test("ufcg declares nothing, so every synced feature is named unsupported", withStore(async store => {
  const result = await sync(fakeSettings(store.path, { institution: "ufcg", credentials: new NavigationError("stop") }), false);

  assert.deepEqual(result.unsupported, ["news", "materials", "grades", "plan", "activity_topics", "task_list", "attendance", "participants"]);
}));

// --- plan deadlines (tests/test_plan_deadlines.py) --------------------------

const PLANO = readFixture("plano.html");
const ID_TURMA = "369279";
const OTHER_ID_TURMA = "379107";

function planClient(plan: CoursePlan | null): Pick<SyncClient, "getCoursePlan"> {
  return { async getCoursePlan() { return plan; } };
}

function sdTurma(idTurma = ID_TURMA): Turma {
  return turma(idTurma, "SD", "DSCO00022");
}

function seededRepo(store: TempStore, ...idTurmas: string[]) {
  const repo = store.repo();
  for (const idTurma of idTurmas.length ? idTurmas : [ID_TURMA]) repo.upsertTurma(sdTurma(idTurma));
  return repo;
}

test("slug normalizes accents and spaces", () => {
  assert.equal(slug("1ª avaliação"), "1a-avaliacao");
  assert.equal(slug("Exame Final"), "exame-final");
  assert.equal(slug("--Ç Ünïcode   ẞ ﬁ--"), "c-unicode-fi");
  assert.equal(slug("日本"), "");
});

test("plan deadline ids are scoped to the turma", () => {
  const id = slug("1ª avaliação");
  assert.equal(derivedDeadlineId(PLAN_SOURCE, ID_TURMA, id, 0), "plan:369279:1a-avaliacao");
  assert.notEqual(derivedDeadlineId(PLAN_SOURCE, OTHER_ID_TURMA, id, 0), derivedDeadlineId(PLAN_SOURCE, ID_TURMA, id, 0));
});

test("plan deadline id ignores the evaluation date", () => {
  assert.equal(derivedDeadlineId(PLAN_SOURCE, ID_TURMA, "exame-final", 0), "plan:369279:exame-final");
});

test("repeated evaluation descriptions get distinct ids", () => {
  assert.equal(derivedDeadlineId(PLAN_SOURCE, ID_TURMA, "reposicao", 1), "plan:369279:reposicao:1");
});

test("syncing the same plan twice yields no new deadlines", withStore(async store => {
  const repo = seededRepo(store);
  try {
    const client = planClient(parseCoursePlan(PLANO, ID_TURMA));
    assert.equal((await syncTurmaPlan(client, repo, sdTurma(), PLANO)).length, 5);
    assert.deepEqual(await syncTurmaPlan(client, repo, sdTurma(), PLANO), []);
  } finally {
    repo.close();
  }
}));

test("a rescheduled evaluation updates in place", withStore(async store => {
  const repo = seededRepo(store);
  try {
    const plan = (date: string): CoursePlan => ({ id_turma: ID_TURMA, schedule: [], evaluations: [{ date, description: "Exame Final" }] });
    assert.equal((await syncTurmaPlan(planClient(plan("17/12/2026")), repo, sdTurma(), PLANO)).length, 1);
    assert.deepEqual(await syncTurmaPlan(planClient(plan("21/12/2026")), repo, sdTurma(), PLANO), []);
    const stored = repo.getDeadlines({ id_turma: ID_TURMA });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].date, "21/12/2026");
  } finally {
    repo.close();
  }
}));

test("a plan from another turma is refused", withStore(async store => {
  const repo = seededRepo(store, ID_TURMA, OTHER_ID_TURMA);
  try {
    const plan: CoursePlan = { id_turma: OTHER_ID_TURMA, schedule: [], evaluations: [{ date: "17/12/2026", description: "Exame Final" }] };
    await assert.rejects(syncTurmaPlan(planClient(plan), repo, sdTurma(ID_TURMA), PLANO), NavigationError);
    assert.deepEqual(repo.getDeadlines(), []);
  } finally {
    repo.close();
  }
}));

test("plan rows do not leak across turmas", withStore(async store => {
  const repo = seededRepo(store, ID_TURMA, OTHER_ID_TURMA);
  try {
    for (const idTurma of [ID_TURMA, OTHER_ID_TURMA]) {
      await syncTurmaPlan(planClient(parseCoursePlan(PLANO, idTurma)), repo, sdTurma(idTurma), PLANO);
    }
    const mine = repo.getDeadlines({ id_turma: ID_TURMA });
    const theirs = repo.getDeadlines({ id_turma: OTHER_ID_TURMA });
    assert.equal(mine.length, 5);
    assert.equal(theirs.length, 5);
    assert.ok(mine.every(item => item.id.startsWith(`plan:${ID_TURMA}:`)));
    assert.ok(theirs.every(item => item.id.startsWith(`plan:${OTHER_ID_TURMA}:`)));
  } finally {
    repo.close();
  }
}));

// --- class activities (tests/test_class_activities.py) ----------------------

const ACTIVITY_TURMA = "377491";
const CLASS_CODE = "DINF00054";
const TOPIC_TITLE = "ATIVIDADE REMOTA -- Atividade 02 :: HQ de exemplo";
const TOPIC_DEADLINE_ID = "topico:377491:atividade-remota-atividade-02-hq-de-exemplo";
const TAREFA_TITLE = "Atividade 02 - Questionário";
const TAREFA_DEADLINE_ID = "tarefa:377491:atividade-02-questionario";
const FORM_URL = "https://docs.google.com/forms/d/e/FORM-EXEMPLO/viewform";
const SLIDES_URL = "https://docs.google.com/presentation/d/SLIDES-EXEMPLO/edit?usp=sharing";
const PORTAL_EVENT_ID = "45959072";

function testeDeSoftware(): FakeSigaa {
  const fake = new FakeSigaa();
  fake.addClass(ACTIVITY_TURMA, CLASS_CODE, "turma_topicos.html");
  return fake;
}

test("sync stores the topic activity as an atividade deadline", withStore(async store => {
  const result = await sync(fakeSettings(store.path), false, { clientFactory: testeDeSoftware().factory });

  assert.ok(result.ok, result.error ?? "");
  assert.deepEqual(result.new_deadlines.map(item => item.id), [TOPIC_DEADLINE_ID]);
  assert.equal(result.classes[0].deadlines_new, 1);
  const stored = store.read(repo => repo.getDeadlines({ id_turma: ACTIVITY_TURMA }));
  assert.equal(stored.length, 1);
  const [item] = stored;
  assert.deepEqual([item.id, item.id_turma, item.kind, item.title, item.date, item.detail], [
    TOPIC_DEADLINE_ID, ACTIVITY_TURMA, "atividade", TOPIC_TITLE, "21/09/2026 a 23/09/2026", "tópico de aula",
  ]);
  const body = JSON.parse(item.body as string);
  assert.deepEqual(body.Links, [SLIDES_URL, FORM_URL]);
  assert.ok(body["Descrição"].includes(FORM_URL));
  assert.equal(body["Período"], "21/09/2026 a 23/09/2026");
  // json.dumps(..., ensure_ascii=False) layout, as the reference stores it.
  assert.ok((item.body as string).startsWith('{"Descrição": "'));
}));

test("sync stores Tarefas page rows as tarefa deadlines", withStore(async store => {
  const fake = testeDeSoftware();
  fake.tarefaPages.set(ACTIVITY_TURMA, readFixture("tarefas.html"));

  const result = await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  assert.ok(result.ok, result.error ?? "");
  const kinds = new Map(store.read(repo => repo.getDeadlines({ id_turma: ACTIVITY_TURMA })).map(item => [item.id, item.kind]));
  assert.equal(kinds.get(TAREFA_DEADLINE_ID), "tarefa");
  assert.equal(kinds.get(TOPIC_DEADLINE_ID), "atividade");
}));

test("a tarefa the portal already lists is not stored twice", withStore(async store => {
  const fake = testeDeSoftware();
  fake.tarefaPages.set(ACTIVITY_TURMA, readFixture("tarefas.html"));
  fake.portalDeadlines = [deadline(PORTAL_EVENT_ID, ACTIVITY_TURMA, "tarefa", TAREFA_TITLE, "21/09 à 23/09")];

  await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  const ids = new Set(store.read(repo => repo.getDeadlines({ id_turma: ACTIVITY_TURMA })).map(item => item.id));
  assert.ok(ids.has(PORTAL_EVENT_ID));
  assert.ok(!ids.has(TAREFA_DEADLINE_ID));
}));

test("a resync is idempotent", withStore(async store => {
  const fake = testeDeSoftware();
  await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  const again = await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  assert.ok(again.ok);
  assert.deepEqual(again.new_deadlines, []);
}));

test("an unparseable Tarefas page fails the class but keeps the rest", withStore(async store => {
  const fake = testeDeSoftware();
  fake.tarefaPages.set(ACTIVITY_TURMA, readFixture("tarefas.html").replace('class="listing"', 'class="grid"'));

  const result = await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  assert.equal(result.ok, false);
  assert.equal(result.error_stage, STAGE_PARSE);
  assert.deepEqual(result.classes[0].errors, [{ stage: STAGE_PARSE, message: "task_list: unrecognized task_list page" }]);
  assert.equal(result.error, "1 class(es) could not be read: DINF00054: task_list: unrecognized task_list page");
  assert.deepEqual(result.new_deadlines.map(item => item.id), [TOPIC_DEADLINE_ID]);
}));

test("a cached tarefa body survives a resync", withStore(async store => {
  const fake = testeDeSoftware();
  fake.portalDeadlines = [deadline(PORTAL_EVENT_ID, ACTIVITY_TURMA, "tarefa", "Tarefa do portal", "21/09 à 23/09")];
  await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });
  store.read(repo => repo.updateDeadlineBody(PORTAL_EVENT_ID, '{"Descrição": "cache"}'));

  await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  const stored = new Map(store.read(repo => repo.getDeadlines()).map(item => [item.id, item]));
  assert.equal(stored.get(PORTAL_EVENT_ID)?.body, '{"Descrição": "cache"}');
}));

test("an institution without these features never fetches them", withStore(async store => {
  const fake = new FakeSigaa();
  fake.addClass(ACTIVITY_TURMA, CLASS_CODE, "turma_topicos.html");
  fake.tarefaPages.set(ACTIVITY_TURMA, readFixture("task_list_changed_markup.html"));
  const credential = generatedPassword();
  const client = fake.factory(TEST_USERNAME, credential, "ufpb");
  const supported = new Set(Object.values(Capability).filter(item => item !== Capability.ACTIVITY_TOPICS && item !== Capability.TASK_LIST));
  const repo = store.repo();
  try {
    const summary = await syncTurma(client, repo, turma(ACTIVITY_TURMA, CLASS_CODE, CLASS_CODE), false, newSyncResult(), supported);

    assert.deepEqual(summary.errors, []);
    assert.equal(summary.deadlines_new, 0);
    assert.deepEqual(repo.getDeadlines(), []);
  } finally {
    repo.close();
  }
}));

test("news bodies are fetched only with fetchBodies, for new items only", withStore(async store => {
  const fake = new FakeSigaa();
  fake.addClass("900001", "TEST0001", "news_remote_class.html");
  fake.bodies.set("90000001", readFixture("news_remote_class_body.html"));

  const plain = await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });
  assert.equal(plain.new_items[0].body, null);
  const again = await sync(fakeSettings(store.path), true, { clientFactory: fake.factory });
  assert.deepEqual(again.new_items, []);

  const other = new TempStore();
  try {
    const withBodies = await sync(fakeSettings(other.path), true, { clientFactory: fake.factory });
    assert.ok(withBodies.new_items[0].body?.includes("será remota"));
    assert.deepEqual(withBodies.classes[0], {
      id_turma: "900001", code: "TEST0001", news_found: 1, news_new: 1, materials_new: 0,
      deadlines_new: 0, grades_changed: 0, attendance_changed: 0, errors: [],
    });
  } finally {
    other.dispose();
  }
}));

test("portal deadlines are counted against their class", withStore(async store => {
  const fake = testeDeSoftware();
  fake.portalDeadlines = [deadline(PORTAL_EVENT_ID, ACTIVITY_TURMA, "tarefa", "Tarefa do portal", "21/09 à 23/09")];

  const result = await sync(fakeSettings(store.path), false, { clientFactory: fake.factory });

  assert.deepEqual(result.new_deadlines.map(item => item.id), [TOPIC_DEADLINE_ID, PORTAL_EVENT_ID]);
  assert.equal(result.classes[0].deadlines_new, 2);
}));
