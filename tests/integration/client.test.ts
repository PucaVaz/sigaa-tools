/**
 * SigaaClient against the loopback mock UFPB server.
 */
import { test } from "node:test";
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
import {
  type MockUfpb,
  type MockUfpbOptions,
  PORTAL_ACTION_PATH,
  requestTo,
  startMockUfpb,
} from "../mock-ufpb/server.js";

const USERNAME = "aluno.teste";
const SD = "369279";

function credentials() {
  return { username: USERNAME, password: randomBytes(16).toString("base64url") };
}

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
