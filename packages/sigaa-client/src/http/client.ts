/**
 * The HTTP client under a SIGAA session: the httpx.Client subset the reference
 * uses, on Node's own `http`/`https` modules.
 *
 * - one cookie jar per client, matched by domain and path like http.cookiejar;
 * - redirects followed by hand so every hop passes the request hooks (the
 *   institution URL guard) before anything is sent to it;
 * - connections that were never established are retried (`connectRetries`),
 *   since nothing was sent on them; nothing else is retried here;
 * - errors keep httpx's class names (ReadTimeout, ConnectError, ...) and
 *   extend HTTPError, which `errorStage` stages as `network`.
 */
import { USER_AGENT } from "../../../core/src/domain/user-agent.js";
import { Agent as HttpAgent, request as httpRequest, STATUS_CODES, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";

import { HTTPError } from "../../../core/src/domain/errors.js";
import { decodeResponseText } from "./charset.js";

export { HTTPError };

export { USER_AGENT };
export const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
export const DEFAULT_TIMEOUT_SECONDS = 30;
// httpx's defaults: at most 20 redirects; connection retries back off 0 s, 0.5 s, 1 s, ...
export const MAX_REDIRECTS = 20;
export const CONNECT_RETRY_BACKOFF_SECONDS = 0.5;
const MILLISECONDS = 1000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SEE_OTHER = 303;
const ACCEPT_ENCODING = "gzip, deflate, br";

export type FormValue = string | readonly string[];
export type FormData = Readonly<Record<string, FormValue>>;
export type Sleep = (seconds: number) => Promise<void>;
/** What a request hook sees of a request about to be sent (every redirect hop included). */
export interface OutgoingRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer | undefined;
}
export type RequestHook = (url: string, request: OutgoingRequest) => void;
/** Called with every response, redirect hops included, like httpx's response event hooks. */
export type ResponseHook = (response: HttpResponse) => void;
/** Seconds: one value for every phase, or separate connect and read limits. */
export type HttpTimeout = number | { readonly connect: number; readonly read: number };

export const realSleep: Sleep = seconds => new Promise(resolve => setTimeout(resolve, seconds * MILLISECONDS));

// --- errors (httpx's hierarchy) -------------------------------------------

export class RequestError extends HTTPError {}
export class TransportError extends RequestError {}
export class TimeoutException extends TransportError {}
export class ConnectTimeout extends TimeoutException {}
export class ReadTimeout extends TimeoutException {}
export class WriteTimeout extends TimeoutException {}
export class ConnectError extends TransportError {}
export class ReadError extends TransportError {}
export class WriteError extends TransportError {}
export class RemoteProtocolError extends TransportError {}
export class DecodingError extends RequestError {}
export class TooManyRedirects extends RequestError {}

const STATUS_CLASS_NAMES: Readonly<Record<number, string>> = {
  1: "Informational response",
  3: "Redirect response",
  4: "Client error",
  5: "Server error",
};

export class HTTPStatusError extends HTTPError {
  constructor(message: string, readonly response: HttpResponse) {
    super(message);
  }

  get status(): number {
    return this.response.status;
  }
}

// --- form encoding ----------------------------------------------------------

const ALWAYS_SAFE_RE = /^[A-Za-z0-9_.\-~]$/;

/** `urllib.parse.quote_plus` of already-encoded bytes. */
export function quotePlusBytes(bytes: Buffer): string {
  let quoted = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (byte === 0x20) quoted += "+";
    else if (byte < 0x80 && ALWAYS_SAFE_RE.test(char)) quoted += char;
    else quoted += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return quoted;
}

/** `urlencode(data, doseq=True)` with every piece encoded by `encode`. */
export function urlencodeForm(data: FormData, encode: (text: string) => Buffer): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    const quotedKey = quotePlusBytes(encode(key));
    for (const item of typeof value === "string" ? [value] : value) {
      pairs.push(`${quotedKey}=${quotePlusBytes(encode(String(item)))}`);
    }
  }
  return pairs.join("&");
}

// --- cookies ----------------------------------------------------------------

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  expires: number | null;
}

function domainMatches(host: string, domain: string): boolean {
  const bare = domain.startsWith(".") ? domain.slice(1) : domain;
  return host === bare || host.endsWith(`.${bare}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  return requestPath.startsWith(cookiePath)
    && (cookiePath.endsWith("/") || requestPath.charAt(cookiePath.length) === "/");
}

/** Netscape-style default path: the request path up to its last slash. */
function defaultCookiePath(path: string): string {
  const slash = path.lastIndexOf("/");
  const directory = slash === -1 ? path : path.slice(0, slash);
  return directory || "/";
}

/** One stored cookie, as `CookieJar.entries()` lists it. */
export interface CookieEntry {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
}

/** A cookie jar matched by domain and path, sent longest path first. */
export class CookieJar {
  // A true private field: the values are live session credentials and must
  // not show up when a client is inspected or logged.
  readonly #cookies: StoredCookie[] = [];

  /** `httpx.Cookies.set(name, value, domain=..., path=...)`. */
  set(name: string, value: string, options: { domain?: string; path?: string } = {}): void {
    this.store({ name, value, domain: options.domain ?? "", path: options.path ?? "/", secure: false, expires: null });
  }

  get(name: string): string | undefined {
    return this.#cookies.find(cookie => cookie.name === name)?.value;
  }

  get size(): number {
    return this.#cookies.length;
  }

  clear(): void {
    this.#cookies.length = 0;
  }

  /** Every stored cookie, in storage order. */
  entries(): CookieEntry[] {
    return this.#cookies.map(({ name, value, domain, path }) => ({ name, value, domain, path }));
  }

  /** Remove the cookie stored under exactly this name, domain and path. */
  delete(name: string, options: { domain: string; path: string }): void {
    const index = this.#cookies.findIndex(
      cookie => cookie.name === name && cookie.domain === options.domain && cookie.path === options.path,
    );
    if (index !== -1) this.#cookies.splice(index, 1);
  }

  private store(cookie: StoredCookie): void {
    const index = this.#cookies.findIndex(
      existing => existing.name === cookie.name && existing.domain === cookie.domain && existing.path === cookie.path,
    );
    const expired = cookie.expires !== null && cookie.expires <= Date.now();
    if (index !== -1) {
      if (expired) this.#cookies.splice(index, 1);
      else this.#cookies[index] = cookie;
    } else if (!expired) {
      this.#cookies.push(cookie);
    }
  }

  /** Store the response's Set-Cookie headers. */
  extract(url: URL, setCookies: readonly string[]): void {
    for (const line of setCookies) {
      const cookie = parseSetCookie(line, url);
      if (cookie !== null) this.store(cookie);
    }
  }

  /** The cookies a request to `url` carries, in the order they are sent. */
  matching(url: URL): CookieEntry[] {
    const host = url.hostname.toLowerCase();
    const now = Date.now();
    const matching = this.#cookies.filter(cookie =>
      (cookie.domain === "" || domainMatches(host, cookie.domain))
      && pathMatches(url.pathname, cookie.path)
      && (!cookie.secure || url.protocol === "https:")
      && (cookie.expires === null || cookie.expires > now));
    // Array.prototype.sort is stable, so equal paths keep insertion order.
    matching.sort((a, b) => b.path.length - a.path.length);
    return matching.map(({ name, value, domain, path }) => ({ name, value, domain, path }));
  }

  /** The Cookie header for a request, or undefined when no cookie applies. */
  header(url: URL): string | undefined {
    const matching = this.matching(url);
    if (matching.length === 0) return undefined;
    return matching.map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
  }
}

function parseSetCookie(line: string, url: URL): StoredCookie | null {
  const [pair, ...attributes] = line.split(";");
  const equals = pair.indexOf("=");
  if (equals <= 0) return null;
  const host = url.hostname.toLowerCase();
  const cookie: StoredCookie = {
    name: pair.slice(0, equals).trim(),
    value: pair.slice(equals + 1).trim(),
    domain: host,
    path: defaultCookiePath(url.pathname),
    secure: false,
    expires: null,
  };
  let maxAge: number | null = null;
  for (const attribute of attributes) {
    const separator = attribute.indexOf("=");
    const key = (separator === -1 ? attribute : attribute.slice(0, separator)).trim().toLowerCase();
    const value = separator === -1 ? "" : attribute.slice(separator + 1).trim();
    if (key === "domain" && value) {
      const domain = value.toLowerCase();
      // Like http.cookiejar, require an embedded dot outside local hosts.
      if (!domain.replace(/^\./, "").includes(".") && host.includes(".") && !host.endsWith(".local")) return null;
      if (!domainMatches(host, domain)) return null;
      cookie.domain = domain.startsWith(".") ? domain : `.${domain}`;
    } else if (key === "path" && value.startsWith("/")) {
      cookie.path = value;
    } else if (key === "secure") {
      cookie.secure = true;
    } else if (key === "max-age" && /^-?\d+$/.test(value)) {
      maxAge = Number(value);
    } else if (key === "expires") {
      const time = Date.parse(value);
      if (!Number.isNaN(time)) cookie.expires = time;
    }
  }
  if (maxAge !== null) cookie.expires = Date.now() + maxAge * MILLISECONDS;
  return cookie;
}

// --- responses ----------------------------------------------------------------

export class HttpResponse {
  private decoded: string | null = null;

  constructor(
    readonly status: number,
    readonly url: string,
    private readonly headerValues: ReadonlyMap<string, readonly string[]>,
    readonly content: Buffer,
    readonly method: string,
  ) {}

  /** A header's value, repeated headers joined by ", " (httpx's view). */
  header(name: string): string | null {
    const values = this.headerValues.get(name.toLowerCase());
    return values === undefined ? null : values.join(", ");
  }

  get headers(): ReadonlyMap<string, readonly string[]> {
    return this.headerValues;
  }

  get charset(): string | null {
    const match = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(this.header("content-type") ?? "");
    return match ? match[1] : null;
  }

  get text(): string {
    if (this.decoded === null) this.decoded = decodeResponseText(this.content, this.charset);
    return this.decoded;
  }

  get isSuccess(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  get isRedirect(): boolean {
    return REDIRECT_STATUSES.has(this.status) && this.header("location") !== null;
  }

  /** httpx's `raise_for_status`: anything but 2xx raises HTTPStatusError. */
  raiseForStatus(): this {
    if (this.isSuccess) return this;
    const errorType = STATUS_CLASS_NAMES[Math.floor(this.status / 100)] ?? "Invalid status code";
    const reason = STATUS_CODES[this.status] ?? "";
    let message = `${errorType} '${this.status} ${reason}' for url '${this.url}'\n`;
    if (this.isRedirect) message += `Redirect location: '${this.header("location")}'\n`;
    message += `For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/${this.status}`;
    throw new HTTPStatusError(message, this);
  }
}

// --- client -------------------------------------------------------------------

export interface HttpClientOptions {
  readonly userAgent?: string;
  readonly timeout?: HttpTimeout;
  readonly followRedirects?: boolean;
  readonly connectRetries?: number;
  readonly sleep?: Sleep;
  readonly requestHooks?: readonly RequestHook[];
  readonly responseHooks?: readonly ResponseHook[];
}

export interface RequestOptions {
  /** Form fields, URL-encoded as UTF-8; a list value repeats the key. */
  readonly data?: FormData;
  /** A ready request body (e.g. a form encoded in another charset). */
  readonly content?: Buffer;
  readonly headers?: Readonly<Record<string, string>>;
  readonly followRedirects?: boolean;
}

interface RawResponse {
  status: number;
  headers: Map<string, string[]>;
  content: Buffer;
}

function timeoutParts(timeout: HttpTimeout): { connect: number; read: number } {
  return typeof timeout === "number" ? { connect: timeout, read: timeout } : timeout;
}

function headerMap(message: IncomingMessage): Map<string, string[]> {
  const headers = new Map<string, string[]>();
  const raw = message.rawHeaders;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index].toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), raw[index + 1]]);
  }
  return headers;
}

function decompress(content: Buffer, encoding: string | undefined): Buffer {
  const codings = (encoding ?? "").toLowerCase().split(",").map(part => part.trim()).filter(Boolean).reverse();
  let body = content;
  try {
    for (const coding of codings) {
      if (coding === "gzip" || coding === "x-gzip") body = gunzipSync(body);
      else if (coding === "deflate") {
        try {
          body = inflateSync(body);
        } catch {
          body = inflateRawSync(body);
        }
      } else if (coding === "br") body = brotliDecompressSync(body);
    }
  } catch (error) {
    throw new DecodingError(String((error as Error).message), { cause: error });
  }
  return body;
}

/** httpx's `_redirect_method`: 303 (and a POST under 301/302) becomes a GET. */
function redirectMethod(status: number, method: string): string {
  if (status === SEE_OTHER && method !== "HEAD") return "GET";
  if ((status === 301 || status === 302) && method === "POST") return "GET";
  return method;
}

export class HttpClient {
  readonly cookies = new CookieJar();
  readonly requestHooks: RequestHook[];
  readonly responseHooks: ResponseHook[];
  private readonly userAgent: string;
  private readonly timeout: { connect: number; read: number };
  private readonly followRedirects: boolean;
  private readonly connectRetries: number;
  private readonly sleep: Sleep;
  private readonly httpAgent = new HttpAgent({ keepAlive: true });
  private readonly httpsAgent = new HttpsAgent({ keepAlive: true });

  constructor(options: HttpClientOptions = {}) {
    this.userAgent = options.userAgent ?? USER_AGENT;
    this.timeout = timeoutParts(options.timeout ?? DEFAULT_TIMEOUT_SECONDS);
    this.followRedirects = options.followRedirects ?? true;
    this.connectRetries = options.connectRetries ?? 0;
    this.sleep = options.sleep ?? realSleep;
    this.requestHooks = [...(options.requestHooks ?? [])];
    this.responseHooks = [...(options.responseHooks ?? [])];
  }

  get(url: string, options: Omit<RequestOptions, "data" | "content"> = {}): Promise<HttpResponse> {
    return this.request("GET", url, options);
  }

  post(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    return this.request("POST", url, options);
  }

  async request(method: string, url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    let body: Buffer | undefined = options.content;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.data !== undefined && body === undefined) {
      body = Buffer.from(urlencodeForm(options.data, text => Buffer.from(text, "utf8")), "ascii");
      headers["Content-Type"] ??= FORM_CONTENT_TYPE;
    }
    const follow = options.followRedirects ?? this.followRedirects;
    let currentUrl = url;
    let currentMethod = method.toUpperCase();
    for (let hops = 0; ; hops++) {
      for (const hook of this.requestHooks) hook(currentUrl, { method: currentMethod, url: currentUrl, headers, body });
      const target = new URL(currentUrl);
      const raw = await this.sendWithConnectRetries(currentMethod, target, headers, body);
      const response = new HttpResponse(raw.status, target.toString(), raw.headers, raw.content, currentMethod);
      for (const hook of this.responseHooks) hook(response);
      if (!follow || !response.isRedirect) return response;
      if (hops >= MAX_REDIRECTS) throw new TooManyRedirects("Exceeded maximum allowed redirects.");
      const nextMethod = redirectMethod(response.status, currentMethod);
      if (nextMethod !== currentMethod) {
        body = undefined;
        delete headers["Content-Type"];
      }
      currentMethod = nextMethod;
      currentUrl = new URL(response.header("location") as string, target).toString();
    }
  }

  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  private async sendWithConnectRetries(
    method: string, url: URL, headers: Record<string, string>, body: Buffer | undefined,
  ): Promise<RawResponse> {
    for (let retry = 0; ; retry++) {
      try {
        return await this.sendOnce(method, url, headers, body);
      } catch (error) {
        const neverConnected = error instanceof ConnectError || error instanceof ConnectTimeout;
        if (!neverConnected || retry >= this.connectRetries) throw error;
        await this.sleep(retry === 0 ? 0 : CONNECT_RETRY_BACKOFF_SECONDS * 2 ** (retry - 1));
      }
    }
  }

  private sendOnce(method: string, url: URL, extraHeaders: Record<string, string>, body: Buffer | undefined): Promise<RawResponse> {
    const secure = url.protocol === "https:";
    const headers: Record<string, string> = {
      Accept: "*/*",
      "Accept-Encoding": ACCEPT_ENCODING,
      "User-Agent": this.userAgent,
      ...extraHeaders,
    };
    const cookie = this.cookies.header(url);
    if (cookie !== undefined) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Length"] = String(body.length);
    else if (method === "POST") headers["Content-Length"] = "0";
    const send = secure ? httpsRequest : httpRequest;
    return new Promise<RawResponse>((resolve, reject) => {
      let connected = false;
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        request.destroy();
        reject(error);
      };
      const request = send(url, {
        method,
        headers,
        agent: secure ? this.httpsAgent : this.httpAgent,
        timeout: this.timeout.connect * MILLISECONDS,
      });
      request.on("socket", socket => {
        const markConnected = () => {
          connected = true;
          request.setTimeout(this.timeout.read * MILLISECONDS);
        };
        if (socket.connecting) socket.once(secure ? "secureConnect" : "connect", markConnected);
        else markConnected();
      });
      request.on("timeout", () => {
        fail(connected ? new ReadTimeout("The read operation timed out") : new ConnectTimeout("timed out"));
      });
      request.on("error", error => {
        if (!connected) fail(new ConnectError(error.message, { cause: error }));
        else if ((error as NodeJS.ErrnoException).code === "ECONNRESET") {
          fail(new RemoteProtocolError("Server disconnected without sending a response.", { cause: error }));
        } else fail(new ReadError(error.message, { cause: error }));
      });
      request.on("response", response => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("aborted", () => fail(new RemoteProtocolError("peer closed connection without sending complete message body")));
        response.on("error", error => fail(new ReadError(error.message, { cause: error })));
        response.on("end", () => {
          if (settled) return;
          if (!response.complete) {
            fail(new RemoteProtocolError("peer closed connection without sending complete message body"));
            return;
          }
          try {
            const content = decompress(Buffer.concat(chunks), response.headers["content-encoding"]);
            const responseHeaders = headerMap(response);
            this.cookies.extract(url, responseHeaders.get("set-cookie") ?? []);
            settled = true;
            resolve({ status: response.statusCode ?? 0, headers: responseHeaders, content });
          } catch (error) {
            fail(error as Error);
          }
        });
      });
      request.end(body);
    });
  }
}
