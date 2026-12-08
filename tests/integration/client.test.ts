/**
 * SigaaClient against the loopback mock UFPB server, compared call by call and
 * request by request with the Python reference SigaaClient run against its own
 * copy of the same mock. Mirrors tests/test_turma_identity.py,
 * tests/test_turma_postback_isolation.py, tests/test_curriculum_client.py,
 * tests/test_academic_documents.py and the client parts of
 * tests/test_classmates_lookup.py, on real HTTP instead of fake sessions.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  LoginRejectedError,
  NavigationError,
  UnsupportedFeatureError,
  WrongTurmaError,
} from "../../packages/core/src/domain/errors.js";
import type { Turma } from "../../packages/core/src/domain/models.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { TransportError } from "../../packages/sigaa-client/src/http/client.js";
import { installMockOrigin } from "../support/mock-origin.js";
import { runTypeScriptClient } from "../support/client-driver.js";
import { type DriverCall, runPythonClient } from "../support/python-client-driver.js";
import type { ProbeOutcome } from "../support/python-probe.js";
import {
  AVA_PATH,
  EXTENSION_REGISTRATION_PATH,
  type MockRequest,
  type MockUfpb,
  type MockUfpbOptions,
  PORTAL_ACTION_PATH,
  PORTAL_ENTRY_PATH,
  requestTo,
  startMockUfpb,
} from "../mock-ufpb/server.js";

const USERNAME = "aluno.teste";
const SD = "369279";
const INGLES = "369164";
const SD_EVENT = "45959072";
const SD_FILE = "1012156";
const SD_NEWS = "46214565";
const REMOTE_NEWS = "90000001";
const OPPORTUNITY = "14225";

function credentials() {
  return { username: USERNAME, password: randomBytes(16).toString("base64url") };
}

const turma = (id: string) => ({ $turma: id });
const saved = (name: string) => ({ $saved: name });

async function withMock<T>(
  options: MockUfpbOptions,
  fn: (client: SigaaClient, mock: MockUfpb) => Promise<T>,
  institution?: string,
): Promise<T> {
  const login = credentials();
  const mock = await startMockUfpb({ ...options, password: login.password });
  const restore = installMockOrigin(mock.origin);
  const client = new SigaaClient(login.username, login.password, { institution });
  try {
    return await fn(client, mock);
  } finally {
    client.close();
    restore();
    await mock.close();
  }
}

/** Replace the mock's origin (it differs per run) wherever it shows up in a result. */
function normalized(value: unknown, origin: string): unknown {
  if (typeof value === "string") return value.split(origin).join("{origin}");
  if (Array.isArray(value)) return value.map(item => normalized(item, origin));
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 1 && entries[0][0] === "$bytes") {
      return { $bytes: normalized(Buffer.from(String(entries[0][1]), "base64").toString("latin1"), origin) };
    }
    return Object.fromEntries(entries.map(([key, item]) => [key, normalized(item, origin)]));
  }
  return value;
}

interface Run {
  outcomes: unknown;
  requests: MockRequest[];
  state: MockUfpb["state"];
}

async function runPython(options: MockUfpbOptions, calls: DriverCall[]): Promise<Run | null> {
  const login = credentials();
  const mock = await startMockUfpb({ ...options, password: login.password });
  try {
    const outcomes = await runPythonClient(mock.origin, login, calls);
    if (outcomes === null) return null;
    return { outcomes: normalized(outcomes, mock.origin), requests: mock.requests, state: mock.state };
  } finally {
    await mock.close();
  }
}

async function runTypeScript(options: MockUfpbOptions, calls: DriverCall[]): Promise<Run> {
  return withMock(options, async (client, mock) => {
    const outcomes: ProbeOutcome[] = await runTypeScriptClient(client, calls);
    return { outcomes: normalized(outcomes, mock.origin), requests: mock.requests, state: mock.state };
  });
}

/** Same outcomes and the same request sequence from both clients. */
async function assertClientParity(t: TestContext, options: MockUfpbOptions, calls: DriverCall[]): Promise<Run> {
  const typescript = await runTypeScript(options, calls);
  const python = await runPython(options, calls);
  if (python === null) {
    t.skip("SIGAA_REFERENCE_PYTHON is not configured");
    return typescript;
  }
  assert.deepStrictEqual(typescript.outcomes, python.outcomes);
  assert.deepStrictEqual(typescript.requests, python.requests);
  assert.deepStrictEqual(typescript.state, python.state);
  return typescript;
}

function count(requests: MockRequest[], method: string, path: string): number {
  return requests.filter(requestTo(method, path)).length;
}

function entries(requests: MockRequest[]): string[] {
  return requests
    .filter(request => request.method === "POST" && request.path === PORTAL_ACTION_PATH)
    .map(request => request.fields.find(([key]) => key === "idTurma")?.[1] ?? "")
    .filter(Boolean);
}

const EVERY_METHOD: DriverCall[] = [
  { method: "get_student" },
  { method: "list_turmas" },
  { method: "list_deadlines" },
  { method: "get_grades" },
  { method: "list_news", args: [turma(SD)] },
  { method: "get_news_body", args: [turma(SD), SD_NEWS] },
  { method: "list_materials", args: [turma(SD)] },
  { method: "download_material", args: [turma(SD), SD_FILE] },
  { method: "get_turma_grades", args: [turma(SD)] },
  { method: "get_attendance", args: [turma(SD)] },
  { method: "get_course_plan", args: [turma(SD)] },
  { method: "list_professors", args: [turma(SD)] },
  { method: "list_classmates", args: [turma(SD)] },
  { method: "list_tarefas", args: [turma(SD)] },
  { method: "list_news", args: [turma(INGLES)] },
  { method: "get_news_body", args: [turma(INGLES), REMOTE_NEWS] },
  { method: "list_activity_topics", args: [turma(INGLES)] },
  { method: "get_tarefa_body", args: [SD_EVENT] },
  { method: "download_tarefa_attachment", args: [SD_EVENT] },
  { method: "list_extension_participations" },
  { method: "list_extension_opportunities" },
  { method: "search_extension_opportunities", args: [2026] },
  { method: "open_extension_selection", args: [OPPORTUNITY], save: "selection" },
  { method: "describe_extension_selection", args: [saved("selection")] },
  // The en dash is posted in the institution's cp1252 form charset.
  { method: "register_extension_interest", args: [saved("selection"), "  Experiência com acervos – voluntário  "] },
  { method: "get_curriculum_status", kwargs: { include_cra: false } },
  { method: "get_curriculum_status" },
  { method: "get_cra" },
  { method: "get_historico_pdf" },
  { method: "get_declaracao_vinculo_pdf" },
  { method: "get_atestado_matricula_html" },
  { method: "open_matricula_curriculo", save: "curriculo" },
  { method: "list_open_turmas", args: [saved("curriculo")] },
  { method: "select_matricula_turmas", args: [[SD], saved("curriculo")], save: "selecionadas" },
  { method: "confirm_matricula", args: [saved("selecionadas")] },
  { method: "find_classmates", args: ["aluno"] },
];

const REFUSALS: DriverCall[] = [
  { method: "get_tarefa_body", args: ["999"] },
  { method: "get_news_body", args: [turma(SD), "1"] },
  { method: "download_material", args: [turma(SD), "missing"] },
  { method: "download_material", args: [turma(SD), "https://example.sharepoint.com/intro-i"] },
  { method: "download_academic_document", args: ["boletim"] },
  { method: "open_extension_selection", args: ["0"] },
  { method: "register_extension_interest", args: ["<html></html>", "   "] },
  { method: "select_matricula_turmas", args: [[SD], "<html><body>nada</body></html>"] },
  { method: "find_classmates", args: ["   "] },
];

test("every client method matches the Python reference, request for request", async t => {
  const run = await assertClientParity(t, {}, EVERY_METHOD);
  assert.equal(run.state.logins, 1);
});

test("refusals raise the reference's errors before or after the same requests", async t => {
  await assertClientParity(t, {}, REFUSALS);
});

test("a cached Principal page feeds exactly one Turma Virtual postback", async t => {
  const run = await assertClientParity(t, {}, [
    { method: "enter_turma", args: [turma(SD)], save: "principal" },
    { method: "get_turma_grades", args: [turma(SD), saved("principal")] },
    { method: "get_course_plan", args: [turma(SD), saved("principal")] },
    { method: "get_news_body", args: [turma(SD), SD_NEWS, saved("principal")] },
    { method: "list_news", args: [turma(SD), saved("principal")] },
    { method: "list_materials", args: [turma(SD), saved("principal")] },
  ]);
  // The explicit entry, then one re-entry each for the plan and the news body.
  assert.deepEqual(entries(run.requests), [SD, SD, SD]);
});

test("entering a turma refreshes the portal once when another turma answers", async t => {
  const run = await assertClientParity(t, { staleTurmaEntries: 1 }, [
    { method: "list_news", args: [turma(SD)] },
    { method: "list_news", args: [turma(INGLES)] },
  ]);
  assert.equal((run.outcomes as Array<{ ok?: unknown[] }>)[1].ok?.length, 1);
  assert.deepEqual(entries(run.requests), [SD, INGLES, INGLES]);
  assert.equal(count(run.requests, "GET", PORTAL_ENTRY_PATH), 2);
});

test("entering a turma fails when another turma keeps answering", async t => {
  const run = await assertClientParity(t, { staleTurmaEntries: 2 }, [
    { method: "list_news", args: [turma(SD)] },
    { method: "list_news", args: [turma(INGLES)] },
  ]);
  assert.deepEqual((run.outcomes as ProbeOutcome[])[1], {
    error: { type: "WrongTurmaError", message: "expected turma 1404138, SIGAA answered with DSCO00022", stage: "parse" },
  });
});

test("a menu page of another turma is refused", async t => {
  const run = await assertClientParity(t, {}, [
    { method: "enter_turma", args: [turma(SD)], save: "principal" },
    { method: "list_news", args: [turma(INGLES)] },
    { method: "get_course_plan", args: [turma(SD), saved("principal")] },
  ]);
  assert.equal((run.outcomes as Array<{ error?: { type: string } }>)[2].error?.type, "WrongTurmaError");
});

test("an expired session is renewed and the request retried once", async t => {
  for (const expiredResponse of ["logon", "public"] as const) {
    const run = await assertClientParity(t, { expireAfter: 2, expiredResponse }, [
      { method: "get_grades" },
      { method: "list_news", args: [turma(SD)] },
    ]);
    assert.equal(run.state.logins, 2, expiredResponse);
    assert.ok((run.outcomes as ProbeOutcome[]).every(outcome => "ok" in outcome), expiredResponse);
  }
});

test("a document postback is rebuilt from a fresh portal after expiry", async t => {
  const run = await assertClientParity(t, { expireAfter: 2 }, [{ method: "get_historico_pdf" }]);
  assert.equal(run.state.logins, 2);
  assert.equal(count(run.requests, "POST", PORTAL_ACTION_PATH), 2);
});

test("expiry inside a turma and inside the curriculum flow behave like the reference", async t => {
  await assertClientParity(t, { expireAfter: 3 }, [
    { method: "list_news", args: [turma(SD)] },
    { method: "get_turma_grades", args: [turma(SD)] },
  ]);
  await assertClientParity(t, { expireAfter: 3 }, [{ method: "get_curriculum_status", kwargs: { include_cra: false } }]);
});

test("an invalid curriculum payload retries the whole flow once, then fails sanitized", async t => {
  const run = await assertClientParity(t, { pages: { curriculum: "portal.html" } }, [
    { method: "get_curriculum_status", kwargs: { include_cra: false } },
  ]);
  assert.equal(run.state.logins, 2);
  assert.equal((run.outcomes as Array<{ error?: { type: string } }>)[0].error?.type, "CurriculumDataError");
});

test("a lost navigation postback is resent; a lost form submission is not", async t => {
  const navigation = await assertClientParity(t, { faults: [{ match: requestTo("POST", AVA_PATH), kind: "drop" }] }, [
    { method: "get_turma_grades", args: [turma(SD)] },
  ]);
  assert.ok("ok" in (navigation.outcomes as ProbeOutcome[])[0]);
  assert.equal(count(navigation.requests, "POST", AVA_PATH), 2);

  const submission = await assertClientParity(
    t,
    { faults: [{ match: requestTo("POST", EXTENSION_REGISTRATION_PATH), kind: "drop" }] },
    [
      { method: "open_extension_selection", args: [OPPORTUNITY], save: "selection" },
      { method: "register_extension_interest", args: [saved("selection"), "Experiência com acervos"] },
    ],
  );
  assert.ok("error" in (submission.outcomes as ProbeOutcome[])[1]);
  assert.equal(count(submission.requests, "POST", EXTENSION_REGISTRATION_PATH), 1);
});

test("HTTP 500 and a dropped portal menu postback surface as network errors", async t => {
  await assertClientParity(t, { faults: [{ match: requestTo("POST", AVA_PATH), kind: "500" }] }, [
    { method: "get_attendance", args: [turma(SD)] },
  ]);
  await assertClientParity(t, { faults: [{ match: requestTo("POST", PORTAL_ACTION_PATH), kind: "drop" }] }, [
    { method: "get_grades" },
  ]);
});

test("a rejected login, an empty news panel and changed markup match the reference", async t => {
  await assertClientParity(t, { rejectLogin: true }, [{ method: "get_student" }]);
  await assertClientParity(t, { emptyNews: true }, [
    { method: "list_news", args: [turma(SD)] },
    { method: "list_news", args: [turma(INGLES)] },
  ]);
  await assertClientParity(t, { changedMarkup: true }, [
    { method: "get_grades" },
    { method: "list_news", args: [turma(SD)] },
    { method: "list_materials", args: [turma(SD)] },
    { method: "list_activity_topics", args: [turma(SD)] },
    { method: "get_turma_grades", args: [turma(SD)] },
    { method: "get_attendance", args: [turma(SD)] },
    { method: "get_course_plan", args: [turma(SD)] },
    { method: "list_professors", args: [turma(SD)] },
    { method: "list_classmates", args: [turma(SD)] },
    { method: "list_tarefas", args: [turma(SD)] },
    { method: "get_news_body", args: [turma(INGLES), REMOTE_NEWS] },
    { method: "get_tarefa_body", args: [SD_EVENT] },
    { method: "list_extension_opportunities" },
    { method: "find_classmates", args: ["aluno"] },
  ]);
});

test("the TypeScript client logs in through the ALTCHA and sends no secret twice", async () => {
  await withMock({}, async (client, mock) => {
    const student = await client.getStudent();
    assert.equal(student.semester, "2026.1");
    assert.equal(mock.state.logins, 1);
    assert.deepEqual(mock.requests.slice(0, 3).map(request => `${request.method} ${request.path}`), [
      "GET /sigaa/logon.jsf",
      "GET /sigaa/gerarDesafioCaptcha",
      "POST /sigaa/logon.jsf",
    ]);
    // The mock strips the password and the captcha answer before recording.
    assert.ok(mock.requests.every(request => request.fields.every(([key]) => key !== "form:senha")));
  });
});

test("a rejected login raises LoginRejectedError", async () => {
  await withMock({ rejectLogin: true }, async client => {
    await assert.rejects(client.listTurmas(), LoginRejectedError);
  });
});

test("WrongTurmaError and NavigationError keep their classes", async () => {
  await withMock({ staleTurmaEntries: 2 }, async client => {
    const [sd, ingles] = await client.listTurmas();
    await client.listNews(sd);
    await assert.rejects(client.listNews(ingles), (error: unknown) =>
      error instanceof WrongTurmaError && error.expected === "1404138" && error.displayed === "DSCO00022");
    await assert.rejects(client.getTarefaBody("999"), NavigationError);
  });
});

test("a lost form submission raises a transport error", async () => {
  await withMock({ faults: [{ match: requestTo("POST", PORTAL_ACTION_PATH), kind: "drop" }] }, async client => {
    await assert.rejects(client.getGrades(), TransportError);
  });
});

test("an institution without a capability is refused before any request", async () => {
  await withMock({}, async (client, mock) => {
    const turmaWithoutCapability: Turma = {
      id_turma: SD, name: "SISTEMAS DISTRIBUÍDOS", code: "DSCO00022", room: null, schedule_raw: null, semester: null,
    };
    await assert.rejects(client.listClassmates(turmaWithoutCapability), UnsupportedFeatureError);
    await assert.rejects(client.getGrades(), UnsupportedFeatureError);
    assert.deepEqual(mock.requests, []);
  }, "ufcg");
});
