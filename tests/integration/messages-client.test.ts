/**
 * SigaaClient Caixa Postal reads against the loopback mock UFPB (TS-only
 * feature, no Python reference to compare with).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  NavigationError,
  UnrecognizedPageError,
  UnsafeUrlError,
  UnsupportedFeatureError,
} from "../../packages/core/src/domain/errors.js";
import { SigaaClient } from "../../packages/sigaa-client/src/client.js";
import { installMockOrigin } from "../support/mock-origin.js";
import {
  MAILBOX_ACTION_PATH,
  MAILBOX_ENTRY_PATH,
  MAILBOX_INBOX_PATH,
  type MockRequest,
  type MockUfpb,
  type MockUfpbOptions,
  startMockUfpb,
} from "../mock-ufpb/server.js";

const USERNAME = "aluno.teste";
const TEACHER_MESSAGE = "5822870";
const BROADCAST_MESSAGE = "5684333";
const MAILBOX_HOST_URL = "https://sigadmin.ufpb.br/cxpostal/caixa_postal.jsf";

async function withMock<T>(
  options: MockUfpbOptions,
  fn: (client: SigaaClient, mock: MockUfpb) => Promise<T>,
  institution?: string,
): Promise<T> {
  const password = randomBytes(16).toString("base64url");
  const mock = await startMockUfpb({ ...options, password });
  const restore = installMockOrigin(mock.origin);
  const client = new SigaaClient(USERNAME, password, { institution });
  try {
    return await fn(client, mock);
  } finally {
    client.close();
    restore();
    await mock.close();
  }
}

const mailboxRequests = (mock: MockUfpb): MockRequest[] =>
  mock.requests.filter(request => request.path.startsWith("/cxpostal/") || request.path.startsWith(MAILBOX_ENTRY_PATH));

test("lists the inbox through SIGAA's mailbox redirect, with GETs only", async () => {
  await withMock({}, async (client, mock) => {
    const messages = await client.listMessages();
    assert.deepEqual(messages.map(item => [item.id, item.sender, item.unread]), [
      [TEACHER_MESSAGE, "yuska", true], [BROADCAST_MESSAGE, "uyguaciara", true], ["5575092", "amascarenhas", true],
    ]);
    assert.deepEqual(mailboxRequests(mock).map(request => [request.method, request.path.split("?")[0]]), [
      ["GET", MAILBOX_ENTRY_PATH], ["GET", MAILBOX_INBOX_PATH],
    ]);
  });
});

test("opens one message by replaying only its row's view link", async () => {
  await withMock({}, async (client, mock) => {
    const message = await client.getMessage(BROADCAST_MESSAGE);
    assert.equal(message.id, BROADCAST_MESSAGE);
    assert.equal(message.sender, "YUSKA PAOLA COSTA AGUIAR");
    const posts = mailboxRequests(mock).filter(request => request.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, MAILBOX_ACTION_PATH);
    assert.deepEqual(posts[0].fields, [
      ["form", "form"],
      ["form:selectOpMarcarMsg", "8"],
      ["form:SelectOneMenuPaginacao", "0"],
      ["form:itens:1:verMsg", "form:itens:1:verMsg"],
      ["idMensagem", BROADCAST_MESSAGE],
      ["javax.faces.ViewState", "j_id1"],
    ]);
  });
});

test("a message the inbox does not list is refused before any postback", async () => {
  await withMock({}, async (client, mock) => {
    await assert.rejects(client.getMessage("1"), NavigationError);
    assert.equal(mailboxRequests(mock).filter(request => request.method === "POST").length, 0);
  });
});

test("an empty inbox is empty; a changed inbox is a parse error, not an empty list", async () => {
  await withMock({ pages: { inbox: "caixa_postal_inbox_empty.html" } }, async client => {
    assert.deepEqual(await client.listMessages(), []);
  });
  await withMock({ changedMarkup: true }, async client => {
    await assert.rejects(client.listMessages(), UnrecognizedPageError);
    await assert.rejects(client.getMessage(TEACHER_MESSAGE), UnrecognizedPageError);
  });
});

test("a postback answered with the inbox again is an unrecognized message page", async () => {
  await withMock({ pages: { message: "caixa_postal_inbox.html" } }, async client => {
    await assert.rejects(client.getMessage(TEACHER_MESSAGE), (error: unknown) =>
      error instanceof UnrecognizedPageError && error.feature === "message");
  });
});

test("an institution without a mailbox is refused before any request", async () => {
  await withMock({}, async (client, mock) => {
    await assert.rejects(client.listMessages(), (error: unknown) =>
      error instanceof UnsupportedFeatureError && error.message === "ufg: unsupported feature messages");
    await assert.rejects(client.getMessage(TEACHER_MESSAGE), UnsupportedFeatureError);
    assert.equal(mock.requests.length, 0);
  }, "ufg");
});

test("only the UFPB session may reach the mailbox host; the shared profile is unchanged", () => {
  const ufpb = new SigaaClient(USERNAME, null);
  const ufg = new SigaaClient(USERNAME, null, { institution: "ufg" });
  try {
    assert.equal(ufpb.profile.fileHosts.has("sigadmin.ufpb.br"), false);
    ufpb.session.profile.validateUrl(MAILBOX_HOST_URL);
    assert.throws(() => ufpb.session.profile.validateUrl("http://sigadmin.ufpb.br/cxpostal/"), UnsafeUrlError);
    assert.throws(() => ufpb.session.profile.validateUrl("https://sigadmin.example/cxpostal/"), UnsafeUrlError);
    assert.throws(() => ufg.session.profile.validateUrl(MAILBOX_HOST_URL), UnsafeUrlError);
  } finally {
    ufpb.close();
    ufg.close();
  }
});
