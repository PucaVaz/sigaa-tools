/**
 * The live and download MCP tools against loopback SIGAA and SIPAC mocks: the
 * Python reference server and the TypeScript one get the same calls, each in
 * its own sandbox, and must answer the same wire results, write the same files
 * and leave the same cached bodies in their stores.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import type { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { type MockUfpbOptions, requestTo, startMockUfpb } from "../mock-ufpb/server.js";
import { referencePython } from "../support/reference-python.js";
import { syntheticTextPdf } from "../support/synthetic-pdf.js";
import {
  callTool,
  type CallOutcome,
  type LiveEnvOptions,
  liveEnv,
  mcpSession,
  portOf,
  removeSandbox,
  sandbox,
  type Sandbox,
  SIDES,
  snapshot,
  startMockSipac,
} from "../support/live-parity.js";

const SD = "369279";
const INGLES = "369164";
const SD_EVENT = "45959072";
const SD_FILE = "1012156";
const SD_NEWS = "46214565";
const REMOTE_NEWS = "90000001";
const OPPORTUNITY = "14225";
const PROCESS_NUMBER = "23074.000001/2099-10";
const USERNAME = "aluno.teste";
// The tool sigaa_sync is ported separately; until it lands the TypeScript list lacks exactly it.
const SYNC_TOOL = "sigaa_sync";

function seed(repo: SqliteRepository): void {
  repo.upsertTurma({ id_turma: SD, name: "SISTEMAS DISTRIBUÍDOS", code: "DSCO00022", room: "CI 103", schedule_raw: "35M45", semester: "2026.1" });
  repo.upsertTurma({ id_turma: INGLES, name: "LINGUA INGLESA I", code: "1404138", room: null, schedule_raw: "7M1", semester: "2026.1" });
  repo.upsertTurma({ id_turma: "999999", name: "TURMA ANTIGA", code: "DSCO00001", room: null, schedule_raw: null, semester: "2025.2" });
  repo.insertNews({ id: SD_NEWS, id_turma: SD, date: "03/06/2026 10:57", title: "Feriado (04/06)", body: null });
  repo.insertNews({ id: REMOTE_NEWS, id_turma: INGLES, date: "01/06/2026", title: "Aula remota", body: null });
  repo.insertNews({ id: "777", id_turma: "999999", date: "01/06/2026", title: "Turma antiga", body: null });
  repo.insertMaterial({ id: SD_FILE, id_turma: SD, topic: "Unidade 1", title: "Slides", kind: "file", url: null });
  repo.insertMaterial({ id: "https://example.invalid/lista", id_turma: SD, topic: "Listas", title: "Lista 1", kind: "link", url: "https://example.invalid/lista" });
  repo.insertMaterial({ id: "555", id_turma: "999999", topic: "Antigo", title: "Arquivo antigo", kind: "file", url: null });
  repo.upsertDeadline({ id: SD_EVENT, id_turma: SD, kind: "tarefa", title: "Trabalho 1", date: "19/05 à 02/06", detail: null, body: null });
  repo.upsertDeadline({ id: "e-cached", id_turma: SD, kind: "tarefa", title: "Cacheada", date: "01/06", detail: null, body: "{\"Descrição\": \"já lida\"}" });
  repo.upsertDeadline({ id: "e-prova", id_turma: SD, kind: "avaliacao", title: "Prova 1", date: "16/06", detail: null, body: null });
}

interface Call {
  tool: string;
  arguments: Record<string, unknown>;
}

interface Scenario {
  mock?: MockUfpbOptions;
  env?: Omit<LiveEnvOptions, "origin" | "sipacOrigin">;
  /** Generate a password and pass it as SIGAA_PASS (default true). */
  withPassword?: boolean;
  calls: Call[];
}

interface SideRun {
  outcomes: CallOutcome[];
  files: ReturnType<typeof snapshot>;
  bodies: unknown[];
}

function storedBodies(box: Sandbox): unknown[] {
  const db = new DatabaseSync(box.store, { readOnly: true });
  try {
    return [
      db.prepare("SELECT id, body FROM news ORDER BY id").all(),
      db.prepare("SELECT id, body FROM deadline ORDER BY id").all(),
    ];
  } finally {
    db.close();
  }
}

interface Ports {
  sigaa: number;
  sipac: number;
}

// Both sides use the same mock ports, so origins embedded in outputs and files match.
async function runSide(side: (typeof SIDES)[number], python: string, scenario: Scenario, ports: Ports): Promise<SideRun> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ password, ...scenario.mock, port: ports.sigaa });
  const sipac = await startMockSipac(undefined, ports.sipac);
  ports.sigaa = portOf(mock.origin);
  ports.sipac = portOf(sipac.origin);
  let box: Sandbox | null = null;
  try {
    box = sandbox(seed);
    const credentials = scenario.withPassword === false ? { username: USERNAME } : { username: USERNAME, password };
    const env = liveEnv(side, box, { credentials, ...scenario.env, origin: mock.origin, sipacOrigin: sipac.origin });
    const session = await mcpSession(side, python, env);
    const outcomes: CallOutcome[] = [];
    try {
      for (const call of scenario.calls) outcomes.push(await callTool(session, box, call.tool, call.arguments));
    } finally {
      await session.close();
    }
    return { outcomes, files: snapshot(box.downloads), bodies: storedBodies(box) };
  } finally {
    if (box) removeSandbox(box);
    await sipac.close();
    await mock.close();
  }
}

async function assertMcpParity(t: { skip: (message: string) => void }, scenario: Scenario): Promise<SideRun | null> {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return null;
  }
  const ports = { sigaa: 0, sipac: 0 };
  const reference = await runSide("python", python, scenario, ports);
  const candidate = await runSide("typescript", python, scenario, ports);
  for (const [index, call] of scenario.calls.entries()) {
    assert.deepStrictEqual(candidate.outcomes[index], reference.outcomes[index], `call ${index + 1} ${call.tool}`);
  }
  assert.deepStrictEqual(candidate.files, reference.files, "downloaded files");
  assert.deepStrictEqual(candidate.bodies, reference.bodies, "cached bodies");
  return reference;
}

const call = (tool: string, args: Record<string, unknown> = {}): Call => ({ tool, arguments: args });

function firstText(outcome: CallOutcome): string {
  return ((outcome.content as { text?: string }[] | undefined)?.[0]?.text) ?? "";
}

test("live reads match the reference: news and task bodies, class reports, curriculum, CRA, extension, SIPAC", async t => {
  const reference = await assertMcpParity(t, {
    calls: [
      call("sigaa_get_news_body", { news_id: SD_NEWS }),
      call("sigaa_get_news_body", { news_id: SD_NEWS }),
      call("sigaa_get_news_body", { news_id: REMOTE_NEWS }),
      call("sigaa_get_news_body", { news_id: "777" }),
      call("sigaa_get_news_body", { news_id: "missing" }),
      call("sigaa_get_tarefa_body", { deadline_id: SD_EVENT }),
      call("sigaa_get_tarefa_body", { deadline_id: SD_EVENT }),
      call("sigaa_get_tarefa_body", { deadline_id: "e-cached" }),
      call("sigaa_get_tarefa_body", { deadline_id: "missing" }),
      call("sigaa_get_attendance", { class_code: "DSCO00022" }),
      call("sigaa_get_attendance", { class_code: "NOPE" }),
      call("sigaa_get_course_plan", { class_code: SD }),
      call("sigaa_find_classmate", { name: "aluno" }),
      call("sigaa_find_classmate", { name: "ninguém" }),
      call("sigaa_get_cra"),
      call("sigaa_get_curriculum"),
      call("sigaa_get_curriculum", { status: "all", required_only: true, period: 2, include_requirements: true, include_cra: false }),
      call("sigaa_list_extension_participations"),
      call("sigaa_search_extension_opportunities", { query: "   " }),
      call("sigaa_search_extension_opportunities", { query: "acervo", year: 2026 }),
      call("sigaa_apply_extension_selection", { opportunity_id: OPPORTUNITY }),
      call("sigaa_apply_extension_selection", { opportunity_id: OPPORTUNITY, confirm: true }),
      call("sigaa_apply_extension_selection", { opportunity_id: OPPORTUNITY, confirm: true, qualifications: "Experiência com acervos – voluntário" }),
      call("sigaa_matricula_open_turmas"),
      call("sipac_get_public_process", { number: PROCESS_NUMBER }),
      call("sipac_get_public_process", { number: "not a number" }),
      call("sipac_search_public_processes", { name: "MARIA" }),
      call("sipac_search_public_processes", { name: "MARIA", identifier: "123" }),
    ],
  });
  // The scenario reaches real pages, not only error paths.
  if (reference) {
    assert.match(firstText(reference.outcomes[0]), /Não haverá aula no feriado/);
    assert.match(firstText(reference.outcomes[9]), /"records"/);
    assert.match(firstText(reference.outcomes[24]), /"interested_parties"/);
  }
});

test("downloads match the reference: files, permissions, messages and readable resources", async t => {
  const reference = await assertMcpParity(t, {
    calls: [
      call("sigaa_download_material", { material_id: SD_FILE }),
      call("sigaa_download_material", { material_id: SD_FILE }),
      call("sigaa_download_material", { material_id: SD_FILE, filename: "slides.pdf" }),
      call("sigaa_download_material", { material_id: SD_FILE, filename: "../escape.pdf" }),
      call("sigaa_download_material", { material_id: "https://example.invalid/lista" }),
      call("sigaa_download_material", { material_id: "555" }),
      call("sigaa_download_material", { material_id: "missing" }),
      call("sigaa_download_tarefa_anexo", { deadline_id: SD_EVENT }),
      call("sigaa_download_tarefa_anexo", { deadline_id: SD_EVENT, filename: "enunciado-2.pdf" }),
      call("sigaa_download_tarefa_anexo", { deadline_id: "missing" }),
      call("sigaa_download_historico"),
      call("sigaa_download_historico"),
      call("sigaa_download_declaracao_vinculo", { filename: "vinculo.pdf" }),
      call("sigaa_download_atestado_matricula"),
      call("sigaa_download_atestado_matricula", { filename: "sub/dir.html" }),
    ],
  });
  if (reference) {
    assert.ok(reference.files.length >= 5, "the reference wrote the downloads");
    assert.ok(reference.files.every(file => file.mode === "600"));
  }
});

test("failures match the reference: no password, rejected login, dead network, unrecognized pages", async t => {
  const everyLive = [
    call("sigaa_get_news_body", { news_id: SD_NEWS }),
    call("sigaa_get_tarefa_body", { deadline_id: SD_EVENT }),
    call("sigaa_get_tarefa_body", { deadline_id: "e-prova" }),
    call("sigaa_get_attendance", { class_code: "DSCO00022" }),
    call("sigaa_get_course_plan", { class_code: "DSCO00022" }),
    call("sigaa_find_classmate", { name: "aluno" }),
    call("sigaa_get_cra"),
    call("sigaa_get_curriculum"),
    call("sigaa_list_extension_participations"),
    call("sigaa_search_extension_opportunities", { query: "acervo" }),
    call("sigaa_apply_extension_selection", { opportunity_id: OPPORTUNITY }),
    call("sigaa_matricula_open_turmas"),
    call("sigaa_download_material", { material_id: SD_FILE }),
    call("sigaa_download_tarefa_anexo", { deadline_id: SD_EVENT }),
    call("sigaa_download_historico"),
  ];
  await assertMcpParity(t, { withPassword: false, calls: everyLive });
  await assertMcpParity(t, { mock: { rejectLogin: true }, calls: everyLive });
  await assertMcpParity(t, { mock: { faults: [{ match: () => true, kind: "drop", times: 1000 }] }, calls: everyLive });
  await assertMcpParity(t, { mock: { changedMarkup: true }, calls: everyLive });
  await assertMcpParity(t, {
    mock: { faults: [{ match: requestTo("POST", "/sigaa/ava/index.jsf"), kind: "500", times: 1000 }] },
    calls: everyLive.slice(0, 6),
  });
});

test("a transcript that reports a CRA answers like the reference", async t => {
  await assertMcpParity(t, {
    mock: { historicoPdf: syntheticTextPdf(["HISTORICO ACADEMICO", "CRA: 8.0"]) },
    calls: [call("sigaa_get_cra"), call("sigaa_get_curriculum"), call("sigaa_get_curriculum", { include_cra: false })],
  });
});

test("capability gates match the reference for institutions without the features", async t => {
  const gated = [
    call("sigaa_get_news_body", { news_id: SD_NEWS }),
    call("sigaa_get_attendance", { class_code: "DSCO00022" }),
    call("sigaa_get_course_plan", { class_code: "DSCO00022" }),
    call("sigaa_find_classmate", { name: "aluno" }),
    call("sigaa_get_cra"),
    call("sigaa_get_curriculum"),
    call("sigaa_list_extension_participations"),
    call("sigaa_search_extension_opportunities", { query: "acervo" }),
    call("sigaa_matricula_open_turmas"),
    call("sigaa_download_material", { material_id: SD_FILE }),
    call("sigaa_download_historico"),
    call("sipac_get_public_process", { number: PROCESS_NUMBER }),
  ];
  await assertMcpParity(t, { env: { institution: "ufg" }, calls: gated });
  await assertMcpParity(t, { env: { institution: "ufcg" }, calls: gated });
});

test("hosted mode withholds the disk writers exactly as the reference does", async t => {
  await assertMcpParity(t, {
    env: { mode: "hosted" },
    calls: [
      call("sigaa_download_material", { material_id: SD_FILE }),
      call("sigaa_download_historico"),
      call("sigaa_get_news_body", { news_id: SD_NEWS }),
    ],
  });
});

async function listings(side: (typeof SIDES)[number], python: string, mode?: string) {
  const box = sandbox();
  try {
    const session = await mcpSession(side, python, liveEnv(side, box, { credentials: null, mode }));
    try {
      return {
        tools: (await session.client.listTools()).tools,
        templates: (await session.client.listResourceTemplates()).resourceTemplates,
      };
    } finally {
      await session.close();
    }
  } finally {
    removeSandbox(box);
  }
}

test("tools/list and resource templates equal the reference's, in order, local and hosted", async t => {
  const python = referencePython();
  if (!python) {
    t.skip("SIGAA_REFERENCE_PYTHON not configured");
    return;
  }
  for (const mode of [undefined, "hosted"]) {
    const reference = await listings("python", python, mode);
    const candidate = await listings("typescript", python, mode);
    const candidateNames = new Set(candidate.tools.map(tool => tool.name));
    const expected = reference.tools.filter(tool => tool.name !== SYNC_TOOL || candidateNames.has(SYNC_TOOL));
    assert.deepStrictEqual(candidate.tools, expected, `tools/list (${mode ?? "local"})`);
    assert.deepStrictEqual(candidate.templates, reference.templates, `resource templates (${mode ?? "local"})`);
  }
});
