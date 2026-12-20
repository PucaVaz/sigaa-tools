/**
 * The classmate search service over a fake client.
 * Mirrors the service tests of tests/test_classmates_lookup.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { UnrecognizedPageError, UnsupportedFeatureError } from "../../packages/core/src/domain/errors.js";
import type { Classmate, Turma } from "../../packages/core/src/domain/models.js";
import { getInstitution } from "../../packages/sigaa-client/src/institutions/registry.js";
import { parseClassmates } from "../../packages/sigaa-client/src/parsers/participantes.js";
import {
  type ClassmateSearch,
  type ClassmateSource,
  findClassmates,
  searchComplete,
  searchToDict,
} from "../../packages/sigaa-client/src/services/classmates.js";
import { ValueError } from "../../packages/sigaa-client/src/python.js";
import { readFixture } from "../support/parser-parity.js";

function turma(id_turma: string, name: string, code: string): Turma {
  return { id_turma, name, code, room: null, schedule_raw: null, semester: null, field: null, form_id: null };
}

const CALCULO = turma("900001", "CÁLCULO DE EXEMPLO", "TEST0001");
const FISICA = turma("900002", "FÍSICA DE EXEMPLO", "TEST0002");

type Roster = Classmate[] | Error;

/** Serves one roster per class; a roster given as an error is raised. */
class FakeClient implements ClassmateSource {
  readonly profile;
  readonly read: string[] = [];

  constructor(private readonly rosters: Record<string, Roster>, institution = "ufpb") {
    this.profile = getInstitution(institution).profile;
  }

  async listTurmas(): Promise<Turma[]> {
    return [CALCULO, FISICA];
  }

  async listClassmates(target: Turma): Promise<Classmate[]> {
    this.read.push(target.id_turma);
    const roster = this.rosters[target.id_turma];
    if (roster instanceof Error) throw roster;
    return roster;
  }
}

function rosters(overrides: Record<string, Roster> = {}): Record<string, Roster> {
  return {
    [CALCULO.id_turma]: parseClassmates(readFixture("participantes.html"), CALCULO.id_turma),
    [FISICA.id_turma]: [
      { id_turma: FISICA.id_turma, name: "ALUNA TRÊS DE EXEMPLO" },
      { id_turma: FISICA.id_turma, name: "OUTRO COLEGA DE EXEMPLO" },
    ],
    ...overrides,
  };
}

function names(search: ClassmateSearch): string[] {
  return search.matches.map(match => match.name);
}

test("a first name finds the classmate in every shared class", async () => {
  const search = await findClassmates(new FakeClient(rosters()), "Tres");
  assert.ok(searchComplete(search));
  assert.deepEqual(search.searched, [CALCULO, FISICA]);
  assert.deepEqual(names(search), ["ALUNA TRÊS DE EXEMPLO"]);
  assert.deepEqual(search.matches[0].turmas, [CALCULO, FISICA]);
});

test("every query word must start a word of the name", async () => {
  const fake = new FakeClient(rosters());
  assert.deepEqual(names(await findClassmates(fake, "aluno ex")), ["ALUNO DOIS DE EXEMPLO", "ALUNO UM DE EXEMPLO"]);
  assert.deepEqual(names(await findClassmates(fake, "luno")), []);
  assert.deepEqual(names(await findClassmates(fake, "aluno colega")), []);
});

test("an unreadable roster makes the search incomplete", async () => {
  const failure = new UnrecognizedPageError("classmates", { forms: 0 });
  const search = await findClassmates(new FakeClient(rosters({ [FISICA.id_turma]: failure })), "tres");
  assert.ok(!searchComplete(search));
  assert.deepEqual(search.searched, [CALCULO]);
  assert.deepEqual(search.matches[0].turmas, [CALCULO]);
  assert.deepEqual(searchToDict(search).errors, [
    { class_id: "900002", code: "TEST0002", name: "FÍSICA DE EXEMPLO", error: "unrecognized classmates page" },
  ]);
});

test("an unexpected failure is not swallowed", async () => {
  await assert.rejects(
    findClassmates(new FakeClient(rosters({ [FISICA.id_turma]: new TypeError("bug") })), "tres"),
    TypeError,
  );
});

test("a blank query is refused before any roster is read", async () => {
  const fake = new FakeClient(rosters());
  await assert.rejects(findClassmates(fake, "   "), (error: unknown) =>
    error instanceof ValueError && /empty/.test(error.message));
  assert.deepEqual(fake.read, []);
});

test("an institution without the capability is refused", async () => {
  const fake = new FakeClient(rosters(), "ufcg");
  await assert.rejects(findClassmates(fake, "tres"), UnsupportedFeatureError);
  assert.deepEqual(fake.read, []);
});
