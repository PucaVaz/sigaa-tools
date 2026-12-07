import assert from "node:assert/strict";
import { test } from "node:test";

import { CurriculumDataError, parseCurriculum, prerequisiteMet } from "../../packages/sigaa-client/src/parsers/curriculum.js";
import type { ProbeArg } from "../support/python-probe.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const MODULE = "sigaa.parsers.curriculum";
const FIXTURE = readFixture("curriculum.json");

type Json = Record<string, unknown>;

function payload(mutate: (data: Json) => void): Json {
  const data = JSON.parse(FIXTURE) as Json;
  mutate(data);
  return data;
}

function progress(data: Json, index = 0): Json {
  return (data.integralizacoes as Json[])[index];
}

function component(data: Json, index = 0): Json {
  return (data.disciplinas as Json[])[index];
}

// From tests/test_curriculum_parser.py, plus the field edge cases the parser handles.
const PAYLOADS: [string, unknown][] = [
  ["fixture text", FIXTURE],
  ["fixture object", JSON.parse(FIXTURE)],
  ["reported percent disagrees", payload(data => { progress(data).porcentagem = "99,99"; })],
  ["html instead of json", "<html><body>sessao expirada</body></html>"],
  ["missing lists", '{"curriculo": "sintetico"}'],
  ["list payload", []],
  ["null payload", null],
  ["zero total with reported percent", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: " 37,5 " }); })],
  ["zero total with numeric percent", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: 12.345 }); })],
  ["zero total with unreadable percent", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: "abc" }); })],
  ["zero total with boolean percent", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: true }); })],
  ["completed without total", payload(data => { Object.assign(progress(data), { concluido: 5, total: 0 }); })],
  ["eighth of the workload", payload(data => { Object.assign(progress(data), { concluido: 1, total: 8 }); })],
  ["exact binary tie", payload(data => { Object.assign(progress(data), { concluido: 1, total: 800 }); })],
  ["exact binary tie rounding up", payload(data => { Object.assign(progress(data), { concluido: 3, total: 800 }); })],
  ["reported percent tie", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: "99.875" }); })],
  ["reported percent with underscores", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: "1_0.5" }); })],
  ["reported percent in hex", payload(data => { Object.assign(progress(data), { concluido: 0, total: 0, porcentagem: "0x10" }); })],
  ["third of the workload", payload(data => { Object.assign(progress(data), { concluido: 100, total: 300 }); })],
  ["string and float hours", payload(data => { Object.assign(progress(data), { concluido: " 120 ", total: 300.0, porcentagem: null }); })],
  ["fractional hours", payload(data => { progress(data).concluido = 12.5; })],
  ["negative hours", payload(data => { progress(data).total = -1; })],
  ["boolean hours", payload(data => { progress(data).total = true; })],
  ["progress not an object", payload(data => { (data.integralizacoes as unknown[])[1] = "x"; })],
  ["blank description", payload(data => { progress(data).descricao = "  "; })],
  ["component not an object", payload(data => { (data.disciplinas as unknown[])[2] = 7; })],
  ["numeric status", payload(data => { component(data, 1).situacao = 3; })],
  ["missing status", payload(data => { delete component(data, 1).situacao; })],
  ["lowercase padded status", payload(data => { component(data, 1).situacao = " concluido "; })],
  ["string requirement flag", payload(data => { component(data).obrigatoria = "true"; })],
  ["string period", payload(data => { component(data).periodo = " 3 "; })],
  ["float period", payload(data => { component(data).periodo = 2.0; })],
  ["object period", payload(data => { component(data).periodo = { x: 1 }; })],
  ["boolean period", payload(data => { component(data).periodo = false; })],
  ["blank prerequisite", payload(data => { component(data, 2).expressaoPreRequisito = "   "; })],
  ["prerequisite met through or", payload(data => { component(data, 2).expressaoPreRequisito = "( SYN0009 ) OU ( SYN0001 )"; })],
  ["garbage prerequisite", payload(data => { component(data, 2).expressaoPreRequisito = "( SYN0001 ) E import os"; })],
  ["blank curriculum", payload(data => { data.curriculo = ""; })],
  ["string workload limits", payload(data => { Object.assign(data, { cargaHorariaMaximaSemestre: "480", cargaHorariaMinimaSemestre: "x", prazoMaximo: 2104 }); })],
];

const DONE = ["AAA0001", "BBB0002"];
const EXPRESSIONS: (string | null)[] = [
  null, "", "   ", "( AAA0001 ) E ( BBB0002 )", "( ZZZ0009 ) OU ( AAA0001 )", "( ZZZ0009 ) E ( AAA0001 )",
  "( ZZZ0009 ) OU ( AAA0001 ) E ( YYY0008 )", "(( AAA0001 ) E (( ZZZ0009 ) OU ( BBB0002 )))", "( )",
  "( AAA0001 ) E import os", "sand", "( AAA0001 ) ( BBB0002 )", "AAA0001AAA0001",
  "True True", "(True", "and", "()()", "( ) and True", "True or", "Fals", "True or Fals", "( ZZZ0009 ) E Fals", "True)",
];

test("parse_curriculum matches the Python reference", t => {
  const cases: ParityCase[] = PAYLOADS.map(([name, data]) => ({
    name: `parse_curriculum ${name}`,
    python: { call: `${MODULE}:parse_curriculum`, args: [data as ProbeArg] },
    typescript: () => parseCurriculum(data),
  }));
  cases.push(...EXPRESSIONS.map(expression => ({
    name: `prerequisite_met ${expression}`,
    python: { call: `${MODULE}:prerequisite_met`, args: [expression, DONE] },
    typescript: () => prerequisiteMet(expression, new Set(DONE)),
  })));
  assertParity(t, cases);
});

test("parse_curriculum decodes UTF-8 bytes like text and rejects undecodable bytes", () => {
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(FIXTURE)]);
  assert.deepEqual(parseCurriculum(withBom), parseCurriculum(FIXTURE));
  assert.throws(() => parseCurriculum(new TextEncoder().encode("<html><body>login</body></html>")), CurriculumDataError);
  assert.throws(() => parseCurriculum(new Uint8Array([0xff, 0xfe, 0x7b])), CurriculumDataError);
});
