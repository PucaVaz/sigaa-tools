/**
 * Public SIPAC client behavior against a loopback server, mirroring
 * tests/test_sipac_client.py and tests/test_sipac_search_client.py. The client
 * keeps its `https://sipac.ufpb.br` URLs (so every host check runs as in
 * production) and only the transport is pointed at 127.0.0.1.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { NetworkError, STAGE_NETWORK } from "../../packages/core/src/domain/errors.js";
import { SipacParseError, ValueError } from "../../packages/sigaa-client/src/parsers/sipac.js";
import {
  HTTPError,
  HTTPStatusError,
  PROCESS_SEARCH_URL,
  SipacClient,
  type SipacClientOptions,
  SipacProcessNotFound,
  TooManyRedirects,
  publicProcessSearchToDict,
  publicProcessToDict,
} from "../../packages/sigaa-client/src/sipac.js";
import { readFixture } from "../support/parser-parity.js";

const NUMBER = "23074.000001/2099-10";

interface SeenRequest {
  method: string;
  path: string;
  body: string;
  cookie?: string;
}

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

type Handler = (request: SeenRequest) => Reply;

async function withServer<T>(handler: Handler, run: (origin: string, seen: SeenRequest[]) => Promise<T>): Promise<T> {
  const seen: SeenRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const request = {
        method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8"), cookie: req.headers.cookie,
      };
      seen.push(request);
      const reply = handler(request);
      res.writeHead(reply.status ?? 200, { "content-type": "text/html; charset=utf-8", ...reply.headers });
      res.end(reply.body ?? "");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function client(origin: string, options: SipacClientOptions = {}): SipacClient {
  return new SipacClient({ transportOrigin: origin, minRequestInterval: 0, ...options });
}

/** A fake monotonic clock that sleeping advances, like the Python tests. */
function fakeTime() {
  const state = { now: 0, sleeps: [] as number[] };
  return {
    state,
    clock: () => state.now,
    sleep: (seconds: number) => {
      state.sleeps.push(seconds);
      state.now += seconds;
    },
  };
}

const lookupFlow: Handler = request => {
  if (request.method === "GET" && request.path.includes("consulta_processo")) {
    return { body: readFixture("sipac_search_form.html") };
  }
  if (request.method === "POST") return { body: readFixture("sipac_search_results.html") };
  return { body: readFixture("sipac_process.html") };
};

test("replays the public GET-POST-GET flow without credentials", async () => {
  await withServer(request => {
    if (request.method === "POST") assert.ok(request.body.includes("NUM_PROTOCOLO=000001"));
    return lookupFlow(request);
  }, async (origin, seen) => {
    const process = await client(origin, { minRequestInterval: 0.25 }).getPublicProcess(NUMBER);

    assert.deepStrictEqual(seen.map(request => request.method), ["GET", "POST", "GET"]);
    assert.ok(!seen.some(request => /cookie|authorization/i.test(JSON.stringify(request))));
    const data = publicProcessToDict(process);
    assert.equal(data.schema_version, 1);
    assert.equal(data.source, "sipac_ufpb_public_portal");
    assert.equal(data.documents[0].kind, "OFÍCIO");
  });
});

test("sends the session cookie from the search form back with the POST, like httpx.Client", async () => {
  // SIPAC ties the JSF ViewState to JSESSIONID: a POST without it is rejected.
  await withServer(request => {
    const reply = lookupFlow(request);
    if (request.method === "GET" && request.path.includes("consulta_processo")) {
      return { ...reply, headers: { "set-cookie": "JSESSIONID=mock-session; Path=/; Secure; HttpOnly" } };
    }
    return reply;
  }, async (origin, seen) => {
    await client(origin).getPublicProcess(NUMBER);

    assert.deepStrictEqual(seen.map(request => request.cookie), [undefined, "JSESSIONID=mock-session", "JSESSIONID=mock-session"]);
  });
});

test("reports a missing process", async () => {
  const empty = "<html><body>Nenhum processo encontrado de acordo com os parâmetros de busca passados.</body></html>";
  await withServer(
    request => ({ body: request.method === "GET" ? readFixture("sipac_search_form.html") : empty }),
    async origin => {
      await assert.rejects(client(origin).getPublicProcess(NUMBER), (error: Error) =>
        error instanceof SipacProcessNotFound && /was not found/.test(error.message));
    },
  );
});

test("does not report unexpected result HTML as missing", async () => {
  await withServer(
    request => ({
      body: request.method === "GET" ? readFixture("sipac_search_form.html") : "<html><body>Maintenance</body></html>",
    }),
    async origin => {
      await assert.rejects(client(origin).getPublicProcess(NUMBER), (error: Error) =>
        error instanceof SipacParseError && /matching row or empty marker/.test(error.message));
    },
  );
});

test("rejects redirects outside the public HTTPS host", async () => {
  await withServer(() => ({ status: 302, headers: { location: "http://127.0.0.1/admin" } }), async (origin, seen) => {
    await assert.rejects(client(origin).getPublicProcess(NUMBER), (error: Error) =>
      error instanceof ValueError && /outside its public HTTPS host/.test(error.message));
    assert.equal(seen.length, 1);
  });
});

test("follows same-host HTTPS redirects manually", async () => {
  await withServer(request => {
    if (request.path === "/redirected-form") return { body: readFixture("sipac_search_form.html") };
    if (request.method === "GET" && request.path.includes("consulta_processo")) {
      return { status: 302, headers: { location: "/redirected-form" } };
    }
    return lookupFlow(request);
  }, async (origin, seen) => {
    const process = await client(origin).getPublicProcess(NUMBER);

    assert.equal(process.number, NUMBER);
    assert.equal(seen[1].path, "/redirected-form");
  });
});

test("a POST answered with 302 is replayed as a GET without the form", async () => {
  await withServer(request => {
    if (request.method === "POST") return { status: 302, headers: { location: "https://sipac.ufpb.br/after-post" } };
    return { body: "ok" };
  }, async (origin, seen) => {
    const response = await client(origin).request("POST", PROCESS_SEARCH_URL, { field: "value" });

    assert.equal(response.status, 200);
    assert.equal(response.url, "https://sipac.ufpb.br/after-post");
    assert.deepStrictEqual(seen.map(r => [r.method, r.path, r.body]), [
      ["POST", "/public/jsp/processos/consulta_processo.jsf", "field=value"],
      ["GET", "/after-post", ""],
    ]);
  });
});

test("stops after the redirect limit", async () => {
  await withServer(() => ({ status: 302, headers: { location: "/loop" } }), async (origin, seen) => {
    await assert.rejects(client(origin).request("GET", PROCESS_SEARCH_URL), (error: Error) =>
      error instanceof TooManyRedirects && error instanceof HTTPError && error.message === "SIPAC exceeded the redirect limit");
    assert.equal(seen.length, 6);
  });
});

test("retries transient responses with bounded backoff", async () => {
  let attempts = 0;
  const time = fakeTime();
  await withServer(request => {
    if (request.method === "GET" && request.path.includes("consulta_processo")) {
      attempts += 1;
      if (attempts < 3) return { status: 503 };
    }
    return lookupFlow(request);
  }, async origin => {
    await client(origin, { retryBackoff: 0.5, sleep: time.sleep }).getPublicProcess(NUMBER);
  });

  assert.equal(attempts, 3);
  assert.deepStrictEqual(time.state.sleeps, [0.5, 1.0]);
});

test("respects Retry-After and does not retry a bare 429", async () => {
  let attempts = 0;
  const time = fakeTime();
  await withServer(() => {
    attempts += 1;
    return attempts === 1 ? { status: 429, headers: { "retry-after": "2" } } : { status: 429 };
  }, async origin => {
    const sipac = client(origin, { clock: time.clock, sleep: time.sleep, retryBackoff: 0.25 });
    await assert.rejects(sipac.getPublicProcess(NUMBER), (error: Error) =>
      error instanceof HTTPStatusError && error.status === 429
      && error.message.startsWith("Client error '429 Too Many Requests' for url "
        + "'https://sipac.ufpb.br/public/jsp/processos/consulta_processo.jsf'"));
  });

  assert.equal(attempts, 2);
  assert.equal(time.state.sleeps.length, 1);
  assert.ok(Math.abs(time.state.sleeps[0] - 2.0) <= 0.01);
});

test("does not retry before a long Retry-After expires", async () => {
  let attempts = 0;
  const time = fakeTime();
  await withServer(() => {
    attempts += 1;
    return attempts === 1 ? { status: 429, headers: { "retry-after": "120" } } : { body: "ok" };
  }, async origin => {
    const sipac = client(origin, { clock: time.clock, sleep: time.sleep, maxRetries: 2 });
    const first = await sipac.request("GET", PROCESS_SEARCH_URL);
    assert.equal(first.status, 429);
    assert.equal(attempts, 1);
    const second = await sipac.request("GET", PROCESS_SEARCH_URL);
    assert.equal(second.status, 200);
  });

  assert.equal(attempts, 2);
  assert.deepStrictEqual(time.state.sleeps, [120.0]);
});

test("an HTTP-date Retry-After in the past retries at once", async () => {
  let attempts = 0;
  const time = fakeTime();
  await withServer(() => {
    attempts += 1;
    return attempts === 1 ? { status: 429, headers: { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" } } : { body: "ok" };
  }, async origin => {
    const response = await client(origin, { clock: time.clock, sleep: time.sleep }).request("GET", PROCESS_SEARCH_URL);
    assert.equal(response.status, 200);
  });

  assert.equal(attempts, 2);
  assert.deepStrictEqual(time.state.sleeps, []);
});

for (const retryAfter of ["1e309", "inf", "3601", "12.5"]) {
  test(`invalid or excessive Retry-After ${retryAfter} does not poison the limiter`, async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    await withServer(() => {
      attempts += 1;
      return { status: 429, headers: { "retry-after": retryAfter } };
    }, async origin => {
      const response = await client(origin, { sleep: seconds => { sleeps.push(seconds); } })
        .request("GET", PROCESS_SEARCH_URL);
      assert.equal(response.status, 429);
    });

    assert.equal(attempts, 1);
    assert.deepStrictEqual(sleeps, []);
  });
}

test("a server-requested cooldown is shared by clients on the same limiter", async () => {
  const time = fakeTime();
  let attempts = 0;
  await withServer(() => {
    attempts += 1;
    return attempts === 1 ? { status: 429, headers: { "retry-after": "120" } } : { body: "ok" };
  }, async origin => {
    const options = { clock: time.clock, sleep: time.sleep, maxRetries: 0 };
    const first = client(origin, options);
    const second = client(origin, { ...options, rateLimiter: first.rateLimiter });
    assert.equal((await first.request("GET", PROCESS_SEARCH_URL)).status, 429);
    assert.equal((await second.request("GET", PROCESS_SEARCH_URL)).status, 200);
  });

  assert.deepStrictEqual(time.state.sleeps, [120.0]);
});

test("spaces requests by the minimum interval", async () => {
  const time = fakeTime();
  await withServer(() => ({ body: "ok" }), async origin => {
    const sipac = client(origin, { clock: time.clock, sleep: time.sleep, minRequestInterval: 0.25 });
    await sipac.request("GET", PROCESS_SEARCH_URL);
    await sipac.request("GET", PROCESS_SEARCH_URL);
  });

  assert.deepStrictEqual(time.state.sleeps, [0.25]);
});

test("a transport failure is retried, then raised as a network error", async () => {
  const sleeps: number[] = [];
  const closed = await withServer(() => ({ body: "ok" }), async origin => origin);
  const sipac = client(closed, { retryBackoff: 0.5, sleep: seconds => { sleeps.push(seconds); } });

  await assert.rejects(sipac.request("GET", PROCESS_SEARCH_URL), (error: Error) =>
    error instanceof HTTPError && error instanceof NetworkError && error.stage === STAGE_NETWORK);
  assert.deepStrictEqual(sleeps, [0.5, 1.0]);
});

test("rate limits each request without retaining results", async () => {
  await withServer(lookupFlow, async (origin, seen) => {
    const sipac = client(origin);
    await sipac.getPublicProcess(NUMBER);
    await sipac.getPublicProcess(NUMBER);
    assert.equal(seen.length, 6);
  });
});

test("searches by name and returns the shared contract", async () => {
  await withServer(request => {
    if (request.method === "GET") return { body: readFixture("sipac_search_form.html") };
    assert.ok(request.body.includes("tipo_consulta=200"));
    assert.ok(request.body.includes("INTERESSADO=JANE+EXAMPLE"));
    return { body: readFixture("sipac_interested_results.html") };
  }, async (origin, seen) => {
    const page = await client(origin).searchPublicProcesses({ name: "JANE EXAMPLE" });

    assert.deepStrictEqual(seen.map(request => request.method), ["GET", "POST"]);
    const data = publicProcessSearchToDict(page);
    assert.deepStrictEqual(data.query, { type: "name", value: "JANE EXAMPLE" });
    assert.equal(data.pagination.page_size, 15);
    assert.equal(data.pagination.returned_results, 1);
  });
});

test("fetches only the requested second page", async () => {
  await withServer(request => {
    return { body: readFixture(request.method === "GET" ? "sipac_search_form.html" : "sipac_interested_results.html") };
  }, async (origin, seen) => {
    const page = await client(origin).searchPublicProcesses({ identifier: "1234567", page: 2 });

    assert.equal(seen.length, 3);
    assert.ok(seen[1].body.includes("tipo_consulta=300"));
    assert.ok(seen[2].path.endsWith("/processos.jsf"));
    assert.ok(seen[2].body.includes("documentoForm%3Adynamic_page=1"));
    assert.equal(page.query_type, "identifier");
    assert.equal(page.page, 2);
  });
});

test("rejects a search page below 1 before any request", async () => {
  await withServer(lookupFlow, async (origin, seen) => {
    await assert.rejects(client(origin).searchPublicProcesses({ name: "JANE EXAMPLE", page: 0 }), (error: Error) =>
      error instanceof ValueError && error.message === "SIPAC search page must be 1 or greater");
    assert.equal(seen.length, 0);
  });
});

for (const search of [{ name: "JANE EXAMPLE" }, { identifier: "1234567" }]) {
  test(`${Object.keys(search)[0]} search does not retain results between calls`, async () => {
    await withServer(request => ({
      body: readFixture(request.method === "GET" ? "sipac_search_form.html" : "sipac_interested_results.html"),
    }), async (origin, seen) => {
      const sipac = client(origin);
      const first = await sipac.searchPublicProcesses(search);
      const second = await sipac.searchPublicProcesses(search);

      assert.equal(seen.length, 4);
      assert.deepStrictEqual(first, second);
      assert.notStrictEqual(first, second);
    });
  });
}
