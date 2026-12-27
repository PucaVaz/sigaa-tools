/**
 * A hosted call acts for one tenant: its own store, its own SIGAA session, and
 * never the server's keyring, environment or store (TS port of PR #51).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { HOSTED_MODE, LOCAL_MODE } from "../../packages/credentials/src/settings.js";
import type { McpContext } from "../../packages/mcp/src/context.js";
import { HOSTED_HIDDEN_TOOLS, registerSigaaTools } from "../../packages/mcp/src/live-tools.js";
import { currentTenant, runAsTenant, Tenant } from "../../packages/mcp/src/tenancy.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { SqliteRepository } from "../../packages/storage-sqlite/src/repository.js";
import { openStore } from "../../packages/storage-sqlite/src/store.js";
import { CHALLENGE_PATH, LOGON_PATH, type MockUfpb, startMockUfpb } from "../mock-ufpb/server.js";
import { installMockOrigin } from "../support/mock-origin.js";

const SD = "369279";
const SD_CODE = "DSCO00022";
const SD_NEWS = "46214565";
const INTERLEAVE_TIMEOUT_MS = 5000;

type ToolOutcome = Awaited<ReturnType<Client["callTool"]>>;

function cookieHeader(): string {
  return `JSESSIONID=${randomBytes(16).toString("hex")}; sigscookie=${randomBytes(8).toString("hex")}`;
}

class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "sigaa-tenancy-"));

  path(name: string): string {
    return join(this.dir, `${name}.db`);
  }

  tenant(name: string, sessionCookie = cookieHeader()): Tenant {
    return new Tenant({ username: `aluno.${name}`, institution: "ufpb", dbPath: this.path(name), sessionCookie });
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

function withRepo<T>(dbPath: string, use: (repo: SqliteRepository) => T): T {
  const repo = new SqliteRepository(openStore(dbPath));
  try {
    return use(repo);
  } finally {
    repo.close();
  }
}

function storeClass(dbPath: string, idTurma: string, code: string): void {
  withRepo(dbPath, repo => repo.upsertTurma({ id_turma: idTurma, name: `TURMA ${code}`, code, room: null, schedule_raw: null, semester: "2026.1" }));
}

function storeNews(dbPath: string): void {
  storeClass(dbPath, SD, SD_CODE);
  withRepo(dbPath, repo => repo.insertNews({ id: SD_NEWS, id_turma: SD, date: "03/06/2026 10:57", title: "Feriado (04/06)", body: null }));
}

function newsBody(dbPath: string): string | null {
  return withRepo(dbPath, repo => repo.getNews().find(item => item.id === SD_NEWS)?.body ?? null);
}

interface OpenedClient {
  username: string;
  cookieHeader: string;
  institution: string | null | undefined;
}

/**
 * The server's own configuration, every member of which a tenant call must
 * leave alone: reading any of them fails the call.
 */
function hostedContext(overrides: Partial<McpContext> = {}, opened: OpenedClient[] = []): McpContext {
  const refuse = (what: string) => () => {
    throw new Error(`a tenant call must not ${what}`);
  };
  return {
    institution: refuse("read the server's institution"),
    settings: refuse("read the server's settings or credentials"),
    openRepository: refuse("open the server's store"),
    openStore: dbPath => new SqliteRepository(openStore(dbPath)),
    today: () => ({ year: 2026, month: 6, day: 1 }),
    downloadDir: refuse("use the server's download directory"),
    createClient: refuse("build a password client"),
    createSessionClient: (username, header, options) => {
      opened.push({ username, cookieHeader: header, institution: options.institution });
      return SigaaClient.fromSessionCookie(username, header, options);
    },
    createSipacClient: refuse("build a SIPAC client"),
    ...overrides,
  };
}

async function connect(context: McpContext, mode = LOCAL_MODE): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0" });
  registerSigaaTools(server, context, mode);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  return client.callTool({ name, arguments: args });
}

function texts(outcome: ToolOutcome): string[] {
  return (outcome.content as Array<{ type: string; text?: string }>).map(block => block.text ?? "");
}

function classCodes(outcome: ToolOutcome): string[] {
  assert.equal(outcome.isError ?? false, false, texts(outcome).join("\n"));
  return texts(outcome).map(text => JSON.parse(text).code);
}

/**
 * Everything written to stderr and the console while `run` runs. stdout is
 * left alone: the test runner reports results on it.
 */
async function captureOutput<T>(run: () => Promise<T>): Promise<{ value: T; output: string }> {
  const chunks: string[] = [];
  const stderr = process.stderr.write.bind(process.stderr);
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const saved = methods.map(method => console[method]);
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  for (const method of methods) console[method] = (...args: unknown[]) => { chunks.push(args.map(String).join(" ")); };
  try {
    const value = await run();
    return { value, output: chunks.join("") };
  } finally {
    process.stderr.write = stderr;
    methods.forEach((method, index) => { console[method] = saved[index]; });
  }
}

/** Resolves once `parties` callers wait, so concurrent calls provably overlap. */
class Barrier {
  private waiting = 0;
  private release!: () => void;
  private readonly opened = new Promise<void>(resolve => { this.release = resolve; });

  constructor(private readonly parties: number) {}

  wait(): Promise<void> {
    if (++this.waiting >= this.parties) this.release();
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the calls did not overlap")), INTERLEAVE_TIMEOUT_MS);
    });
    return Promise.race([this.opened, timeout]).finally(() => clearTimeout(timer));
  }
}

const TENANT_ONE_USERNAME = "aluno.um";

async function exportedCookie(username: string, password: string): Promise<string> {
  const client = new SigaaClient(username, password, { institution: "ufpb" });
  try {
    return await client.exportSessionCookie();
  } finally {
    client.close();
  }
}

async function withMock(use: (mock: MockUfpb, password: string) => Promise<void>): Promise<void> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ password, sigscookie: true });
  const restore = installMockOrigin(mock.origin);
  try {
    await use(mock, password);
  } finally {
    restore();
    await mock.close();
  }
}

function passwordLogins(mock: MockUfpb, since: number): string[] {
  return mock.requests.slice(since).map(request => request.path.split("?")[0])
    .filter(path => path === LOGON_PATH || path === CHALLENGE_PATH);
}

// --- the tenant and its scope -------------------------------------------------

test("the session cookie never shows in String, JSON, inspect or the tenant's keys", () => {
  const box = new Sandbox();
  try {
    const header = cookieHeader();
    const tenant = box.tenant("um", header);
    const values = header.split("; ").map(pair => pair.split("=")[1]);
    const views = [
      String(tenant), `${tenant}`, JSON.stringify(tenant), JSON.stringify({ tenant }),
      inspect(tenant), inspect(tenant, { showHidden: true, depth: Infinity }), inspect({ nested: [tenant] }),
      Object.keys(tenant).join(","), JSON.stringify(Object.entries(tenant)), JSON.stringify(structuredClone({ ...tenant })),
    ];
    for (const view of views) for (const value of values) assert.ok(!view.includes(value), view);
    assert.equal(tenant.sessionCookie, header);
    assert.match(String(tenant), /aluno\.um/);
  } finally {
    box.dispose();
  }
});

test("a tenant is immutable and refuses a header that is not a Cookie header, without echoing it", () => {
  const box = new Sandbox();
  try {
    const tenant = box.tenant("um");
    assert.throws(() => { (tenant as { username: string }).username = "aluno.outro"; });
    const secret = randomBytes(12).toString("base64url");
    assert.throws(() => box.tenant("dois", secret), (error: unknown) =>
      error instanceof Error && !error.message.includes(secret) && !String(error.stack).includes(secret));
    assert.throws(() => new Tenant({ username: "", institution: "ufpb", dbPath: box.path("x"), sessionCookie: cookieHeader() }));
    assert.throws(() => new Tenant({ username: "aluno.x", institution: "nowhere", dbPath: box.path("x"), sessionCookie: cookieHeader() }));
    assert.throws(() => new Tenant({ username: "aluno.x", institution: "ufpb", dbPath: "", sessionCookie: cookieHeader() }));
  } finally {
    box.dispose();
  }
});

test("the scope sets, nests and restores the tenant", async () => {
  const box = new Sandbox();
  try {
    const first = box.tenant("um");
    const second = box.tenant("dois");
    assert.equal(currentTenant(), null);
    await runAsTenant(first, async () => {
      assert.equal(currentTenant(), first);
      runAsTenant(second, () => assert.equal(currentTenant(), second));
      await Promise.resolve();
      assert.equal(currentTenant(), first);
    });
    assert.equal(currentTenant(), null);
  } finally {
    box.dispose();
  }
});

test("concurrent scopes each keep their own tenant across awaits", async () => {
  const box = new Sandbox();
  try {
    const tenants = [box.tenant("um"), box.tenant("dois"), box.tenant("tres")];
    const barrier = new Barrier(tenants.length);
    const seen = await Promise.all(tenants.map(tenant => runAsTenant(tenant, async () => {
      await barrier.wait();
      await new Promise(resolve => setImmediate(resolve));
      return currentTenant();
    })));
    assert.deepEqual(seen, tenants);
  } finally {
    box.dispose();
  }
});

// --- tools inside a scope -----------------------------------------------------

test("store tools read only the tenant's own store; without a scope the server's", async () => {
  const box = new Sandbox();
  try {
    storeClass(box.path("server"), "900000", "SERVER01");
    const first = box.tenant("um");
    const second = box.tenant("dois");
    storeClass(first.dbPath, "900001", "TEST0001");
    storeClass(second.dbPath, "900002", "TEST0002");
    const client = await connect(hostedContext({
      institution: () => "ufpb",
      openRepository: () => new SqliteRepository(openStore(box.path("server"))),
    }));
    try {
      assert.deepEqual(classCodes(await call(client, "sigaa_list_classes")), ["SERVER01"]);
      assert.deepEqual(classCodes(await runAsTenant(first, () => call(client, "sigaa_list_classes"))), ["TEST0001"]);
      assert.deepEqual(classCodes(await runAsTenant(second, () => call(client, "sigaa_list_classes"))), ["TEST0002"]);
    } finally {
      await client.close();
    }
  } finally {
    box.dispose();
  }
});

test("a tenant call never touches the server's institution, settings, store or credentials", async () => {
  const box = new Sandbox();
  try {
    const tenant = box.tenant("um");
    storeClass(tenant.dbPath, "900001", "TEST0001");
    const client = await connect(hostedContext());
    try {
      for (const name of ["sigaa_list_classes", "sigaa_list_news", "sigaa_whats_new", "sigaa_export_ics", "sigaa_list_deadlines"]) {
        const outcome = await runAsTenant(tenant, () => call(client, name));
        assert.equal(outcome.isError ?? false, false, `${name}: ${texts(outcome).join("\n")}`);
      }
    } finally {
      await client.close();
    }
  } finally {
    box.dispose();
  }
});

test("concurrent interleaved calls of two tenants each use their own client and store", async () => {
  const box = new Sandbox();
  try {
    const tenants = [box.tenant("um"), box.tenant("dois")];
    for (const tenant of tenants) storeNews(tenant.dbPath);
    const barrier = new Barrier(tenants.length);
    const opened: OpenedClient[] = [];
    // Each fake client answers with the account it was built for, after both calls are in flight.
    const client = await connect(hostedContext({
      createSessionClient: (username, header, options) => {
        opened.push({ username, cookieHeader: header, institution: options.institution });
        return {
          async listTurmas() { return [{ id_turma: SD, name: "TURMA", code: SD_CODE, room: null, schedule_raw: null, semester: "2026.1" }]; },
          async getNewsBody() {
            await barrier.wait();
            return `aviso de ${username}`;
          },
          close() {},
        } as unknown as SigaaClient;
      },
    }));
    try {
      const outcomes = await Promise.all(tenants.map(tenant =>
        runAsTenant(tenant, () => call(client, "sigaa_get_news_body", { news_id: SD_NEWS }))));
      assert.deepEqual(outcomes.map(texts), tenants.map(tenant => [`aviso de ${tenant.username}`]));
      assert.deepEqual(tenants.map(tenant => newsBody(tenant.dbPath)), tenants.map(tenant => `aviso de ${tenant.username}`));
      assert.deepEqual(
        [...opened].sort((a, b) => a.username.localeCompare(b.username)),
        [...tenants].sort((a, b) => a.username.localeCompare(b.username))
          .map(tenant => ({ username: tenant.username, cookieHeader: tenant.sessionCookie, institution: "ufpb" })),
      );
    } finally {
      await client.close();
    }
  } finally {
    box.dispose();
  }
});

test("live tools run on the tenant's exported session and never log in with a password", async () => {
  await withMock(async (mock, password) => {
    const box = new Sandbox();
    try {
      const tenant = box.tenant("um", await exportedCookie(TENANT_ONE_USERNAME, password));
      storeClass(tenant.dbPath, SD, SD_CODE);
      const opened: OpenedClient[] = [];
      const client = await connect(hostedContext({}, opened));
      const since = mock.requests.length;
      try {
        const { value: outcomes, output } = await captureOutput(() => runAsTenant(tenant, async () => [
          await call(client, "sigaa_get_attendance", { class_code: SD_CODE }),
          await call(client, "sigaa_list_extension_participations"),
          await call(client, "sigaa_list_messages"),
        ]));
        for (const outcome of outcomes) assert.equal(outcome.isError ?? false, false, texts(outcome).join("\n"));
        assert.ok(JSON.parse(texts(outcomes[0])[0]).records.length > 0);
        assert.deepEqual(passwordLogins(mock, since), []);
        assert.equal(opened.length, outcomes.length);
        assert.ok(opened.every(entry => entry.username === tenant.username && entry.cookieHeader === tenant.sessionCookie));
        assertNoCookie(tenant, [output, ...outcomes.map(outcome => JSON.stringify(outcome))]);
      } finally {
        await client.close();
      }
    } finally {
      box.dispose();
    }
  });
});

test("sigaa_sync fills the tenant's store from the tenant's session", async () => {
  await withMock(async (mock, password) => {
    const box = new Sandbox();
    try {
      const tenant = box.tenant("um", await exportedCookie(TENANT_ONE_USERNAME, password));
      const client = await connect(hostedContext());
      const since = mock.requests.length;
      try {
        const outcome = await runAsTenant(tenant, () => call(client, "sigaa_sync"));
        const payload = JSON.parse(texts(outcome)[0]);
        assert.equal(payload.ok, true, payload.error);
        assert.equal(payload.classes, 2);
        assert.deepEqual(withRepo(tenant.dbPath, repo => repo.getTurmas().map(turma => turma.id_turma).sort()), ["369164", SD]);
        assert.deepEqual(passwordLogins(mock, since), []);
        assertNoCookie(tenant, [JSON.stringify(outcome)]);
      } finally {
        await client.close();
      }
    } finally {
      box.dispose();
    }
  });
});

test("an expired tenant session fails as an auth error that does not show the cookie", async () => {
  await withMock(async mock => {
    const box = new Sandbox();
    try {
      // A cookie of the right shape that SIGAA never issued is a dead session.
      const tenant = box.tenant("um", cookieHeader());
      const client = await connect(hostedContext());
      const since = mock.requests.length;
      try {
        const { value: outcomes, output } = await captureOutput(() => runAsTenant(tenant, async () => [
          await call(client, "sigaa_get_cra"),
          await call(client, "sigaa_sync"),
        ]));
        assert.equal(outcomes[0].isError, true);
        assert.match(texts(outcomes[0])[0], /expired/);
        const sync = JSON.parse(texts(outcomes[1])[0]);
        assert.equal(sync.ok, false);
        assert.match(sync.error, /expired/);
        assert.deepEqual(passwordLogins(mock, since), []);
        assertNoCookie(tenant, [output, ...outcomes.map(outcome => JSON.stringify(outcome))]);
      } finally {
        await client.close();
      }
    } finally {
      box.dispose();
    }
  });
});

// Valid arguments, so the call reaches the tenant guard instead of failing validation.
function diskToolArguments(name: string): Record<string, unknown> {
  if (name.endsWith("material")) return { material_id: "1" };
  if (name.endsWith("anexo")) return { deadline_id: "1" };
  if (name === "sigaa_submit_tarefa") return { deadline_id: "1", file_path: "/nonexistent/entrega.pdf" };
  return {};
}

test("tools that use the server's disk refuse a tenant, even in local mode", async () => {
  const box = new Sandbox();
  try {
    const tenant = box.tenant("um");
    const client = await connect(hostedContext());
    try {
      for (const name of HOSTED_HIDDEN_TOOLS) {
        const outcome = await runAsTenant(tenant, () => call(client, name, diskToolArguments(name)));
        assert.equal(outcome.isError, true, name);
        assert.match(texts(outcome)[0], /not available to a hosted tenant/);
      }
    } finally {
      await client.close();
    }
  } finally {
    box.dispose();
  }
});

test("hosted mode lists the same tools inside and outside a scope", async () => {
  const box = new Sandbox();
  try {
    const client = await connect(hostedContext(), HOSTED_MODE);
    try {
      const outside = (await client.listTools()).tools.map(tool => tool.name);
      const inside = (await runAsTenant(box.tenant("um"), () => client.listTools())).tools.map(tool => tool.name);
      assert.deepEqual(inside, outside);
      assert.ok(outside.every(name => !HOSTED_HIDDEN_TOOLS.has(name)));
    } finally {
      await client.close();
    }
  } finally {
    box.dispose();
  }
});

function assertNoCookie(tenant: Tenant, views: string[]): void {
  const values = tenant.sessionCookie.split(";").map(pair => pair.trim().split("=")[1]);
  for (const view of views) for (const value of values) assert.ok(!view.includes(value), "the session cookie leaked");
}
