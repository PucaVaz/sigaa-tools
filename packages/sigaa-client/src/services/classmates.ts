/**
 * Find which of the student's classes a classmate takes.
 *
 * Each roster is read live from the class's Participantes page and never stored;
 * only the names that match the query leave this module.
 *
 * Mirrors sigaa/services/classmates.py.
 */
import { Capability } from "../../../core/src/domain/capabilities.js";
import { HTTPError, ParseError } from "../../../core/src/domain/errors.js";
import type { Classmate, Turma } from "../../../core/src/domain/models.js";
import { pySplit } from "../html/soup.js";
import { AuthError } from "../http/session.js";
import type { InstitutionProfile } from "../institutions/base.js";
import { fold } from "../parsers/common.js";
import { compareCodePoints, ValueError } from "../python.js";

/** What the search needs from a SigaaClient. */
export interface ClassmateSource {
  readonly profile: InstitutionProfile;
  listTurmas(): Promise<Turma[]>;
  listClassmates(turma: Turma): Promise<Classmate[]>;
}

export interface ClassmateMatch {
  name: string;
  turmas: Turma[];
}

export interface ClassFailure {
  turma: Turma;
  error: string;
}

export interface ClassmateSearch {
  query: string;
  searched: Turma[];
  matches: ClassmateMatch[];
  failures: ClassFailure[];
}

export interface ClassmateSearchDict {
  query: string;
  complete: boolean;
  classes_searched: number;
  matches: Array<{ name: string; classes: TurmaDict[] }>;
  errors: Array<TurmaDict & { error: string }>;
}

interface TurmaDict {
  class_id: string;
  code: string | null;
  name: string;
}

// What reading one class's roster can raise. It is recorded against that class,
// so an unreadable roster makes the search incomplete instead of hiding a match.
function isClassError(error: unknown): error is Error {
  return error instanceof AuthError || error instanceof ParseError
    || error instanceof ValueError || error instanceof HTTPError;
}

/** False when a roster could not be read, so a missing match proves nothing. */
export function searchComplete(search: ClassmateSearch): boolean {
  return search.failures.length === 0;
}

/**
 * Classmates whose name matches `query`, with the classes shared with them.
 *
 * Every word of the query must start a word of the name, ignoring case and
 * accents: 'romulo' and 'rom' find 'RÔMULO', 'ana' does not find 'MARIANA'.
 */
export async function findClassmates(client: ClassmateSource, query: string): Promise<ClassmateSearch> {
  client.profile.require(Capability.CLASSMATES);
  const words = pySplit(fold(query));
  if (words.length === 0) throw new ValueError("classmate name is empty");
  const search: ClassmateSearch = { query, searched: [], matches: [], failures: [] };
  const matches = new Map<string, ClassmateMatch>();
  for (const turma of await client.listTurmas()) {
    let roster: Classmate[];
    try {
      roster = await client.listClassmates(turma);
    } catch (error) {
      if (!isClassError(error)) throw error;
      search.failures.push({ turma, error: error.message });
      continue;
    }
    search.searched.push(turma);
    for (const classmate of roster) {
      if (!nameMatches(classmate.name, words)) continue;
      let match = matches.get(classmate.name);
      if (match === undefined) {
        match = { name: classmate.name, turmas: [] };
        matches.set(classmate.name, match);
      }
      match.turmas.push(turma);
    }
  }
  search.matches = [...matches.values()].sort((left, right) => compareCodePoints(fold(left.name), fold(right.name)));
  return search;
}

function nameMatches(name: string, words: string[]): boolean {
  const nameWords = pySplit(fold(name));
  return words.every(word => nameWords.some(part => part.startsWith(word)));
}

/** The JSON contract shared by `sigaa classmates --json` and the MCP tool. */
export function searchToDict(search: ClassmateSearch): ClassmateSearchDict {
  return {
    query: search.query,
    complete: searchComplete(search),
    classes_searched: search.searched.length,
    matches: search.matches.map(match => ({ name: match.name, classes: match.turmas.map(turmaDict) })),
    errors: search.failures.map(failure => ({ ...turmaDict(failure.turma), error: failure.error })),
  };
}

function turmaDict(turma: Turma): TurmaDict {
  return { class_id: turma.id_turma, code: turma.code, name: turma.name };
}
