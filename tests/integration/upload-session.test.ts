/**
 * Multipart encoding and the single-shot upload POST behind task submission
 * (TS-only: the Python reference never uploads). An upload changes account
 * state, so it is sent exactly once: never resent after a lost response, never
 * replayed after a re-login.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { ReadTimeout, RemoteProtocolError } from "../../packages/sigaa-client/src/http/client.js";
import { encodeMultipart } from "../../packages/sigaa-client/src/http/multipart.js";
import { Session } from "../../packages/sigaa-client/src/http/session.js";
import type { Navigator } from "../../packages/sigaa-client/src/institutions/base.js";
import { PROFILE as UFPB } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { type Handler, html, loopbackProfile, withServer } from "../support/loopback.js";

const SHORT_TIMEOUT_SECONDS = 0.2;
const BOUNDARY = "sigaa-test-boundary";
const CONTENT = Buffer.from("print('ola')\n");
const LOGGED_OUT_PAGE = '<html><a href="/sigaa/logon.jsf">Entrar</a></html>';

class CountingNavigator {
  logins = 0;
  async login(): Promise<string> {
    this.logins++;
    return "portal";
  }
  looksLoggedOut(text: string): boolean {
    return text.includes("logon.jsf");
  }
}

function upload(filename = "solucao.py") {
  return encodeMultipart(
    [["formResponder", "formResponder"], ["javax.faces.ViewState", "j_id3"]],
    { field: "formResponder:idArquivo", filename, content: CONTENT, contentType: "application/octet-stream" },
    "cp1252",
    BOUNDARY,
  );
}

async function withUploadSession(
  handler: Handler,
  fn: (context: { url: string; session: Session; navigator: CountingNavigator; requests: () => number; waits: number[] }) => Promise<void>,
): Promise<void> {
  await withServer(handler, async server => {
    const profile = loopbackProfile(UFPB, server.origin);
    const navigator = new CountingNavigator();
    const waits: number[] = [];
    const session = new Session("test-student", randomBytes(16).toString("base64url"), {
      profile,
      navigator: navigator as unknown as Navigator,
      sleep: async seconds => {
        waits.push(seconds);
      },
      timeout: SHORT_TIMEOUT_SECONDS,
    });
    session.authenticated = true;
    try {
      await fn({ url: `${server.origin}/sigaa/ava/TarefaTurma/enviarTarefa.jsf`, session, navigator, requests: () => server.requests.length, waits });
    } finally {
      session.close();
    }
  });
}

test("a multipart body carries the fields in order, then the file, in the form charset", () => {
  const encoded = upload("solução.py");
  assert.equal(encoded.contentType, `multipart/form-data; boundary=${BOUNDARY}`);
  assert.equal(encoded.body.toString("latin1"), [
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="formResponder"',
    "",
    "formResponder",
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="javax.faces.ViewState"',
    "",
    "j_id3",
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="formResponder:idArquivo"; filename="solu\xe7\xe3o.py"',
    "Content-Type: application/octet-stream",
    "",
    "print('ola')\n",
    `--${BOUNDARY}--`,
    "",
  ].join("\r\n"));
});

test("a random boundary is used by default and never occurs in the content", () => {
  const first = encodeMultipart([], { field: "f", filename: "a.txt", content: CONTENT, contentType: "text/plain" }, "utf-8");
  const second = encodeMultipart([], { field: "f", filename: "a.txt", content: CONTENT, contentType: "text/plain" }, "utf-8");
  assert.notEqual(first.contentType, second.contentType);
  assert.throws(() => encodeMultipart([], {
    field: "f", filename: "a.txt", content: Buffer.from(`x--${BOUNDARY}y`), contentType: "text/plain",
  }, "utf-8", BOUNDARY), /boundary/);
});

test("names a header cannot carry, or text the charset cannot store, are refused before any request", () => {
  for (const filename of ['a"b.py', "a\r\nb.py", "a\\b.py", "a\x00b.py"]) {
    assert.throws(() => upload(filename), (error: unknown) => error instanceof Error && error.name === "ValueError"
      && /file name/.test(error.message), filename);
  }
  assert.throws(() => upload("relatório 🙂.pdf"), (error: unknown) =>
    error instanceof Error && error.name === "ValueError" && /cannot store/.test(error.message));
});

test("an upload is sent once with its multipart body and returns the answer", async () => {
  let seen: { type: string | undefined; body: string } | undefined;
  await withUploadSession(request => {
    seen = { type: request.headers["content-type"], body: request.body.toString("latin1") };
    return html("<html>Sair do SIGAA</html>");
  }, async ({ url, session, requests }) => {
    const answer = await session.postUpload(url, upload());
    assert.equal(answer.text, "<html>Sair do SIGAA</html>");
    assert.equal(answer.loggedOut, false);
    assert.equal(requests(), 1);
  });
  assert.equal(seen?.type, `multipart/form-data; boundary=${BOUNDARY}`);
  assert.equal(seen?.body, upload().body.toString("latin1"));
});

test("an upload whose response is lost is never resent", async () => {
  for (const how of ["hang", "drop"] as const) {
    await withUploadSession(() => how, async ({ url, session, requests, waits }) => {
      await assert.rejects(session.postUpload(url, upload()), how === "hang" ? ReadTimeout : RemoteProtocolError);
      assert.equal(requests(), 1);
      assert.deepEqual(waits, []);
    });
  }
});

test("an upload answered with the login page is reported, never replayed after a re-login", async () => {
  await withUploadSession(() => html(LOGGED_OUT_PAGE), async ({ url, session, navigator, requests }) => {
    const answer = await session.postUpload(url, upload());
    assert.equal(answer.loggedOut, true);
    assert.equal(navigator.logins, 0);
    assert.equal(requests(), 1);
  });
});

test("an upload answered with an HTTP error is not resent", async () => {
  await withUploadSession(() => ({ status: 500, body: "erro" }), async ({ url, session, requests }) => {
    await assert.rejects(session.postUpload(url, upload()), (error: unknown) => error instanceof Error && /500/.test(error.message));
    assert.equal(requests(), 1);
  });
});
