import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import type { InstitutionProfile, InstitutionProfileFields } from "../../packages/sigaa-client/src/institutions/base.js";

// Loopback stand-ins for SIGAA: a node:http server on 127.0.0.1 and a profile
// whose URLs point at it. Nothing in these tests leaves the machine.

export interface RecordedRequest {
  readonly method: string;
  /** Path and query, as the server received them. */
  readonly target: string;
  readonly path: string;
  readonly url: string;
  readonly body: Buffer;
  readonly headers: IncomingMessage["headers"];
}

export interface Reply {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: string | Buffer;
}

/** What a handler returns: a reply, "drop" (close the socket unanswered) or "hang" (never answer). */
export type Outcome = Reply | "drop" | "hang";
export type Handler = (request: RecordedRequest) => Outcome | Promise<Outcome>;

export interface LoopbackServer {
  readonly origin: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

/** `port` 0 (the default) picks a free one; a fixed port lets two runs share one origin. */
export async function startServer(handler: Handler, port = 0): Promise<LoopbackServer> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  let origin = "";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const target = req.url ?? "/";
      const parsed = new URL(target, origin);
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        target,
        path: parsed.pathname,
        url: parsed.toString(),
        body: Buffer.concat(chunks),
        headers: req.headers,
      };
      requests.push(recorded);
      const outcome = await handler(recorded);
      if (outcome === "drop") {
        req.socket.destroy();
        return;
      }
      if (outcome === "hang") return;
      res.writeHead(outcome.status ?? 200, { "Content-Type": "text/html;charset=UTF-8", ...(outcome.headers ?? {}) });
      res.end(outcome.body ?? "");
    });
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      for (const socket of sockets) socket.destroy();
      server.close(error => (error ? reject(error) : resolve()));
    }),
  };
}

/** Run `fn` against a fresh server, closing it afterwards. */
export async function withServer<T>(handler: Handler, fn: (server: LoopbackServer) => Promise<T>): Promise<T> {
  const server = await startServer(handler);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

/** The profile with every URL moved from its HTTPS host to the loopback origin. */
export function loopbackProfile(profile: InstitutionProfile, origin: string): InstitutionProfile {
  const changes: Record<string, unknown> = { allowInsecureLoopback: true };
  for (const [name, value] of Object.entries(profile)) {
    if (typeof value === "string" && value.startsWith(profile.host)) changes[name] = origin + value.slice(profile.host.length);
  }
  return profile.replace(changes as Partial<InstitutionProfileFields>);
}

/** `parse_qs(body)` of a urlencoded request body. */
export function formFields(body: Buffer): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  for (const [key, value] of new URLSearchParams(body.toString("latin1"))) (fields[key] ??= []).push(value);
  return fields;
}

export function html(body: string, extra: Reply = {}): Reply {
  return { status: 200, ...extra, body };
}

export function redirect(location: string, status = 302): Reply {
  return { status, headers: { Location: location } };
}
