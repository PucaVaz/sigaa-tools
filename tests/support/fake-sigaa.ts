/**
 * Scripted stand-ins for SigaaClient, ported from tests/conftest.py (FakeSigaa)
 * and tests/test_parallel_sync.py (_Sigaa). Injected through sync's
 * `clientFactory`, the way the Python tests monkeypatch `sync.SigaaClient`.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Capability } from "../../packages/core/src/domain/capabilities.js";
import type { Deadline, NewsItem, Student, Turma } from "../../packages/core/src/domain/models.js";
import { getInstitution, replaceInstitutionForTesting } from "../../packages/sigaa-client/src/institutions/registry.js";
import { parseNewsBody, parseNewsList } from "../../packages/sigaa-client/src/parsers/news.js";
import { parseTarefaList } from "../../packages/sigaa-client/src/parsers/tarefa-list.js";
import { parseActivityTopics } from "../../packages/sigaa-client/src/parsers/topicos.js";
import type { ClientFactory, SyncClient, SyncSettings } from "../../packages/sigaa-client/src/services/sync.js";
import { openStore } from "../../packages/storage-sqlite/src/store.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { readFixture } from "./parser-parity.js";

export const TEST_USERNAME = "aluno.teste";

export function generatedPassword(): string {
  return randomBytes(16).toString("base64url");
}

export function turma(id_turma: string, name: string, code: string | null = null): Turma {
  return { id_turma, name, code, room: null, schedule_raw: null, semester: null };
}

export function student(): Student {
  return { matricula: "000", name: "ALUNO TESTE", course: null, email: null, semester: null };
}

export function newsItem(id: string, id_turma: string, date: string, title: string): NewsItem {
  return { id, id_turma, date, title, body: null, form_id: null };
}

export function deadline(id: string, id_turma: string, kind: string, title: string, date: string): Deadline {
  return { id, id_turma, kind, title, date, detail: null, body: null };
}

/** A temporary directory holding `t.db`, removed by `dispose`. */
export class TempStore {
  readonly dir = mkdtempSync(join(tmpdir(), "sigaa-sync-"));
  readonly path = join(this.dir, "t.db");

  repo(): SqliteRepository {
    return new SqliteRepository(openStore(this.path));
  }

  /** Run `read` on a fresh connection and close it. */
  read<T>(read: (repo: SqliteRepository) => T): T {
    const repo = this.repo();
    try {
      return read(repo);
    } finally {
      repo.close();
    }
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export interface FakeSettingsOptions {
  institution?: string;
  syncSessions?: number;
  credentials?: [string, string] | Error;
}

/** The slice of Settings sync reads, with credentials that resolve unless told otherwise. */
export function fakeSettings(dbPath: string, options: FakeSettingsOptions = {}): SyncSettings {
  const credentials = options.credentials ?? [TEST_USERNAME, generatedPassword()];
  return {
    dbPath,
    institution: options.institution ?? "ufpb",
    syncSessions: options.syncSessions ?? 7,
    requireCredentials: () => {
      if (credentials instanceof Error) throw credentials;
      return credentials;
    },
  };
}

/**
 * conftest.FakeSigaa: `pages` maps a turma id to its Principal page, `tarefaPages`
 * to its Tarefas page (a declared-empty one by default), `bodies` a news id to its
 * Visualizar page. `failure` is thrown on first contact, as a login or network
 * problem would be.
 */
export class FakeSigaa {
  turmas: Turma[] = [];
  pages = new Map<string, string>();
  tarefaPages = new Map<string, string>();
  bodies = new Map<string, string>();
  portalDeadlines: Deadline[] = [];
  failure: unknown = null;
  logins: Array<[string, string]> = [];
  /** Replace one client method, like monkeypatching the Python client class. */
  overrides: Partial<Record<keyof SyncClient, (...args: never[]) => unknown>> = {};

  addClass(idTurma: string, code: string, pageFixture: string): void {
    this.turmas.push(turma(idTurma, code, code));
    this.pages.set(idTurma, readFixture(pageFixture));
  }

  readonly factory: ClientFactory = (username, password) => {
    this.logins.push([username, password]);
    const fake = this;
    const client: SyncClient = {
      async getStudent() {
        if (fake.failure !== null) throw fake.failure;
        return student();
      },
      async listTurmas() { return [...fake.turmas]; },
      async enterTurma(target) { return fake.pages.get(target.id_turma) as string; },
      async listNews(target, html) { return parseNewsList(html as string, target.id_turma); },
      async getNewsBody(_target, newsId) {
        const html = fake.bodies.get(newsId);
        return html ? parseNewsBody(html) : null;
      },
      async listMaterials() { return []; },
      async listActivityTopics(target, html) { return parseActivityTopics(html as string, target.id_turma); },
      async listTarefas(target) {
        const html = fake.tarefaPages.get(target.id_turma) || readFixture("task_list_empty.html");
        return parseTarefaList(html, target.id_turma);
      },
      async getTurmaGrades() { return null; },
      async getCoursePlan() { return null; },
      async getAttendance() { return null; },
      async listProfessors() { return []; },
      async listDeadlines() { return [...fake.portalDeadlines]; },
      async getGrades() { return []; },
      close() {},
    };
    return Object.assign(client, this.overrides) as SyncClient;
  };
}

// --- a partially onboarded institution (tests/test_sync_capabilities.py) -----

const PARTIAL = new Set([Capability.PORTAL, Capability.NEWS, Capability.MATERIALS]);
const DECLARED_EMPTY_NEWS_PAGE = `<html><body><div class="headerBloco">Notícias</div>
<div class="hidden"></div><div>Não há notícias cadastradas</div></body></html>`;

/** A client that records calls and fails on any feature the profile does not declare. */
export function partialClient(calls: string[]): () => SyncClient {
  return () => new Proxy({
    async getStudent() { return student(); },
    async listTurmas() { return [turma("1050315", "SISTEMAS DISTRIBUÍDOS 1")]; },
    async enterTurma() { calls.push("enter_turma"); return DECLARED_EMPTY_NEWS_PAGE; },
    async listNews() { calls.push("news"); return []; },
    async listMaterials() { calls.push("materials"); return []; },
    async listDeadlines() { calls.push("deadlines"); return []; },
    close() {},
  } as Record<string, unknown>, {
    get(target, name) {
      if (name in target || typeof name === "symbol" || name === "then") return target[name as string];
      // Any feature the profile does not declare must never be called.
      throw new Error(`sync called unsupported ${String(name)}`);
    },
  }) as unknown as SyncClient;
}

/** Swap UFG's profile for one that declares only `PARTIAL`; returns the restore function. */
export function installPartialInstitution(): () => void {
  const provider = getInstitution("ufg");
  return replaceInstitutionForTesting("ufg", { profile: provider.profile.replace({ capabilities: PARTIAL }), navigator: provider.navigator });
}

