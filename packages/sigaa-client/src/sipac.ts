/**
 * Public SIPAC/UFPB client and shared process presentation contract.
 * Mirrors sigaa/sipac.py on Node's built-in `fetch`.
 */
import { USER_AGENT } from "../../core/src/domain/user-agent.js";
import { STATUS_CODES } from "node:http";

import { NetworkError } from "../../core/src/domain/errors.js";
import { CookieJar } from "./http/client.js";
import type { SipacProcess, SipacProcessSearchPage } from "../../core/src/domain/models.js";
import {
  PUBLIC_HOST,
  SipacParseError,
  ValueError,
  buildInterestedSearchPayload,
  buildProcessSearchPayload,
  buildResultsPageRequest,
  normalizeInterestedSearch,
  normalizeProcessNumber,
  parseProcessDetailUrl,
  parseProcessSearchPage,
  parsePublicProcess,
} from "./parsers/sipac.js";
import { pyRepr } from "../../core/src/domain/python.js";
import { urljoin, urlparse } from "./parsers/py-url.js";

export { PUBLIC_HOST, SipacParseError, ValueError };

export const PROCESS_SEARCH_URL = `${PUBLIC_HOST}/public/jsp/processos/consulta_processo.jsf`;
// Same browser identity as sigaa/config.py's USER_AGENT.

const PUBLIC_HOSTNAME = "sipac.ufpb.br";
const HTTPS_PORT = 443;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const METHOD_CHANGING_REDIRECTS = new Set([301, 302]);
const SEE_OTHER = 303;
const TOO_MANY_REQUESTS = 429;
const TRANSIENT_STATUSES = new Set([TOO_MANY_REQUESTS, 500, 502, 503, 504]);
const MAX_REDIRECTS = 5;
const MAX_AUTOMATIC_RETRY_AFTER = 30.0;
const MAX_SHARED_COOLDOWN = 3600.0;
const MAX_RETRY_AFTER_DIGITS = 10;
const DEFAULT_MIN_REQUEST_INTERVAL = 0.25;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BACKOFF = 0.25;
const DEFAULT_TIMEOUT_SECONDS = 30.0;
const MILLISECONDS_PER_SECOND = 1000;
const MAX_PORT = 65535;
const SEARCH_PAGE_SIZE = 15;
const SCHEMA_VERSION = 1;
const SOURCE = "sipac_ufpb_public_portal";
const STATUS_DOCS_URL = "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status";
const ERROR_TYPES: Readonly<Record<number, string>> = {
  1: "Informational response",
  3: "Redirect response",
  4: "Client error",
  5: "Server error",
};
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const DEFAULT_CHARSET = "utf-8";
const CHARSET_RE = /charset\s*=\s*"?([^";\s]+)/i;
const ASCII_DIGITS_RE = /^[0-9]+$/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// RFC 2822 date as `email.utils.parsedate_to_datetime` reads a Retry-After.
const HTTP_DATE_RE = /^(?:[A-Za-z]{3},?\s*)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+([A-Za-z]+|[+-]\d{4}))?\s*$/;
const TWO_DIGIT_YEAR_PIVOT = 50;

/** Base of every SIPAC transport failure, as `httpx.HTTPError`. */
export class HTTPError extends NetworkError {}

export class HTTPStatusError extends HTTPError {}

export class TooManyRedirects extends HTTPError {}

/** The request never got an answer (refused, reset, timed out). */
export class TransportError extends HTTPError {}

/** Raised when SIPAC answers that no process has the requested number. */
export class SipacProcessNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export type Clock = () => number;
export type Sleep = (seconds: number) => void | Promise<void>;

const monotonicSeconds: Clock = () => performance.now() / MILLISECONDS_PER_SECOND;
const realSleep: Sleep = seconds =>
  new Promise(resolve => setTimeout(resolve, seconds * MILLISECONDS_PER_SECOND));

export class RateLimiter {
  readonly interval: number;
  private lastRequestAt: number | null = null;
  private blockedUntil = 0.0;

  constructor(interval: number, private readonly clock: Clock, private readonly sleep: Sleep) {
    this.interval = Math.max(0.0, interval);
  }

  async wait(): Promise<void> {
    for (;;) {
      const now = this.clock();
      const embargoDelay = this.blockedUntil - now;
      const intervalDelay = this.lastRequestAt !== null ? this.interval - (now - this.lastRequestAt) : 0.0;
      const delay = Math.max(embargoDelay, intervalDelay);
      if (delay <= 0) {
        this.lastRequestAt = now;
        return;
      }
      // Re-check after sleeping: a concurrent 429 may have extended the
      // embargo before this request is allowed through.
      await this.sleep(delay);
    }
  }

  /** Apply one server-requested cooldown to every client sharing this limiter. */
  defer(delay: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.clock() + delay);
  }
}

const SHARED_RATE_LIMITER = new RateLimiter(DEFAULT_MIN_REQUEST_INTERVAL, monotonicSeconds, realSleep);

export interface SipacResponse {
  readonly status: number;
  /** The public SIPAC URL that answered, whatever transport carried it. */
  readonly url: string;
  readonly headers: Headers;
  readonly text: string;
}

export interface SipacClientOptions {
  /**
   * Send requests to this origin (e.g. a loopback test server) while every URL
   * the client builds, validates and reports stays on the public SIPAC host.
   */
  transportOrigin?: string;
  clock?: Clock;
  sleep?: Sleep;
  minRequestInterval?: number;
  maxRetries?: number;
  retryBackoff?: number;
  timeoutSeconds?: number;
  /** Share one server-requested cooldown between clients. */
  rateLimiter?: RateLimiter;
}

export interface InterestedPartySearch {
  name?: string | null;
  identifier?: string | null;
  page?: number;
}

type Method = "GET" | "POST";
type Form = Record<string, string>;

/** `urllib.parse.quote_plus` of UTF-8 text, as httpx encodes form data. */
function quotePlus(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
}

function encodeForm(form: Form): string {
  return Object.entries(form).map(([key, value]) => `${quotePlus(key)}=${quotePlus(value)}`).join("&");
}

function decodeBody(body: ArrayBuffer, contentType: string | null): string {
  const charset = CHARSET_RE.exec(contentType ?? "")?.[1] ?? DEFAULT_CHARSET;
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder(DEFAULT_CHARSET).decode(body);
  }
}

/** `httpx.Response.raise_for_status`. */
export function raiseForStatus(response: SipacResponse): void {
  const { status } = response;
  if (status >= 200 && status < 300) return;
  const errorType = ERROR_TYPES[Math.floor(status / 100)] ?? "Invalid status code";
  const location = response.headers.get("location");
  const redirect = REDIRECT_STATUSES.has(status) && location !== null
    ? `\nRedirect location: '${location}'`
    : "";
  throw new HTTPStatusError(
    `${errorType} '${status} ${STATUS_CODES[status] ?? ""}' for url '${response.url}'${redirect}\n`
      + `For more information check: ${STATUS_DOCS_URL}/${status}`,
    status,
  );
}

/** Python's `urlparse(url).port`, which rejects malformed ports. */
function portOf(hostinfo: string): number | null {
  const port = hostinfo.startsWith("[") ? hostinfo.split("]").slice(1).join("]").replace(/^:/, "")
    : hostinfo.split(":").slice(1).join(":");
  if (!port) return null;
  if (!ASCII_DIGITS_RE.test(port)) throw new ValueError(`Port could not be cast to integer value as ${pyRepr(port)}`);
  const value = Number(port);
  if (value > MAX_PORT) throw new ValueError("Port out of range 0-65535");
  return value;
}

function hostnameOf(hostinfo: string): string | null {
  const host = hostinfo.startsWith("[") ? hostinfo.slice(1).split("]")[0] : hostinfo.split(":")[0];
  return host ? host.toLowerCase() : null;
}

function validatedUrl(url: string): string {
  const parsed = urlparse(url);
  const at = parsed.netloc.lastIndexOf("@");
  const hostinfo = parsed.netloc.slice(at + 1);
  if (
    parsed.scheme !== "https"
    || hostnameOf(hostinfo) !== PUBLIC_HOSTNAME
    || at >= 0
    || ![null, HTTPS_PORT].includes(portOf(hostinfo))
  ) {
    throw new ValueError("SIPAC refused a redirect outside its public HTTPS host");
  }
  return url;
}

/** Seconds of a Retry-After header, or null when it is unusable. */
export function retryAfterSeconds(header: string | null): number | null {
  if (header === null) return null;
  let requested: number;
  if (ASCII_DIGITS_RE.test(header)) {
    if (header.length > MAX_RETRY_AFTER_DIGITS) return null;
    requested = Number(header);
  } else {
    const retryAt = parseHttpDate(header);
    if (retryAt === null) return null;
    requested = (retryAt - Date.now()) / MILLISECONDS_PER_SECOND;
  }
  requested = Math.max(0.0, requested);
  return requested <= MAX_SHARED_COOLDOWN ? requested : null;
}

/** Epoch milliseconds of an RFC 2822 date; a missing or unknown zone is UTC. */
function parseHttpDate(value: string): number | null {
  const match = HTTP_DATE_RE.exec(value.trim());
  if (match === null) return null;
  const [, day, monthName, rawYear, hour, minute, second, zone] = match;
  const month = MONTHS.indexOf(monthName.toLowerCase());
  if (month < 0) return null;
  let year = Number(rawYear);
  if (rawYear.length === 2) year += year < TWO_DIGIT_YEAR_PIVOT ? 2000 : 1900;
  let offsetMinutes = 0;
  if (zone && /^[+-]\d{4}$/.test(zone)) {
    const sign = zone.startsWith("-") ? -1 : 1;
    offsetMinutes = sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3)));
  }
  const values = [Number(day), Number(hour), Number(minute), Number(second ?? 0)];
  const timestamp = Date.UTC(year, month, values[0], values[1], values[2], values[3]);
  const check = new Date(timestamp);
  if (check.getUTCDate() !== values[0] || values[1] > 23 || values[2] > 59 || values[3] > 60) return null;
  return timestamp - offsetMinutes * 60 * MILLISECONDS_PER_SECOND;
}

/** Read-only client for SIPAC's unauthenticated public portal. */
export class SipacClient {
  readonly rateLimiter: RateLimiter;
  // httpx.Client keeps cookies: SIPAC rejects a form POST without the JSESSIONID its GET issued.
  private readonly cookies = new CookieJar();
  private readonly transportOrigin: string | null;
  private readonly sleep: Sleep;
  private readonly maxRetries: number;
  private readonly retryBackoff: number;
  private readonly timeoutMilliseconds: number;

  constructor(options: SipacClientOptions = {}) {
    const clock = options.clock ?? monotonicSeconds;
    const minRequestInterval = options.minRequestInterval ?? DEFAULT_MIN_REQUEST_INTERVAL;
    this.transportOrigin = options.transportOrigin ?? null;
    this.sleep = options.sleep ?? realSleep;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryBackoff = Math.max(0.0, options.retryBackoff ?? DEFAULT_RETRY_BACKOFF);
    this.timeoutMilliseconds = (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * MILLISECONDS_PER_SECOND;
    const usesDefaults = this.transportOrigin === null
      && clock === monotonicSeconds
      && this.sleep === realSleep
      && minRequestInterval === DEFAULT_MIN_REQUEST_INTERVAL;
    this.rateLimiter = options.rateLimiter
      ?? (usesDefaults ? SHARED_RATE_LIMITER : new RateLimiter(minRequestInterval, clock, this.sleep));
  }

  async getPublicProcess(processNumber: string): Promise<SipacProcess> {
    const number = normalizeProcessNumber(processNumber);
    const form = await this.request("GET", PROCESS_SEARCH_URL);
    raiseForStatus(form);
    const payload = buildProcessSearchPayload(form.text, number);

    const results = await this.request("POST", PROCESS_SEARCH_URL, payload);
    raiseForStatus(results);
    const detailUrl = parseProcessDetailUrl(results.text, number);
    if (detailUrl === null) throw new SipacProcessNotFound(`SIPAC process ${number} was not found`);

    const detail = await this.request("GET", detailUrl);
    raiseForStatus(detail);
    const process = parsePublicProcess(detail.text, { publicUrl: detailUrl });
    if (process.number !== number) throw new SipacParseError("SIPAC returned a different process than requested");
    return process;
  }

  async searchPublicProcesses({ name = null, identifier = null, page = 1 }: InterestedPartySearch): Promise<SipacProcessSearchPage> {
    if (page < 1) throw new ValueError("SIPAC search page must be 1 or greater");
    const [queryType, query] = normalizeInterestedSearch({ name, identifier });
    const form = await this.request("GET", PROCESS_SEARCH_URL);
    raiseForStatus(form);
    const [payloadType, payloadQuery, payload] = buildInterestedSearchPayload(form.text, { name, identifier });
    if (payloadType !== queryType || payloadQuery !== query) {
      throw new SipacParseError("SIPAC search criteria changed while building payload");
    }

    let results = await this.request("POST", PROCESS_SEARCH_URL, payload);
    raiseForStatus(results);
    if (page > 1) {
      const [pageUrl, pagePayload] = buildResultsPageRequest(results.text, page);
      results = await this.request("POST", pageUrl, pagePayload);
      raiseForStatus(results);
    }
    return parseProcessSearchPage(results.text, { queryType, query, page });
  }

  /** One request with SIPAC-host-only manual redirects, retries and rate limiting. */
  async request(method: Method, url: string, form?: Form): Promise<SipacResponse> {
    let currentMethod = method;
    let currentUrl = validatedUrl(url);
    let currentForm = form;
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
      const response = await this.requestWithRetries(currentMethod, currentUrl, currentForm);
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      if (redirectCount === MAX_REDIRECTS) throw new TooManyRedirects("SIPAC exceeded the redirect limit");
      const location = response.headers.get("location");
      if (!location) return response;
      const nextUrl = validatedUrl(urljoin(response.url, location));
      if (response.status === SEE_OTHER || (METHOD_CHANGING_REDIRECTS.has(response.status) && currentMethod !== "GET")) {
        currentMethod = "GET";
        currentForm = undefined;
      }
      currentUrl = nextUrl;
    }
    throw new Error("unreachable");
  }

  private async requestWithRetries(method: Method, url: string, form: Form | undefined): Promise<SipacResponse> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.rateLimiter.wait();
      const retryDelay = this.retryBackoff * 2 ** attempt;
      let response: SipacResponse;
      try {
        response = await this.send(method, url, form);
      } catch (error) {
        if (!(error instanceof TransportError) || attempt === this.maxRetries) throw error;
        await this.sleep(retryDelay);
        continue;
      }
      if (!TRANSIENT_STATUSES.has(response.status)) return response;
      if (response.status === TOO_MANY_REQUESTS) {
        const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
        if (retryAfter === null) return response;
        this.rateLimiter.defer(retryAfter);
        if (attempt === this.maxRetries || retryAfter > MAX_AUTOMATIC_RETRY_AFTER) return response;
        continue;
      }
      if (attempt === this.maxRetries) return response;
      await this.sleep(retryDelay);
    }
    throw new Error("unreachable");
  }

  private transportUrl(url: string): string {
    if (this.transportOrigin === null) return url;
    const target = new URL(url);
    return `${this.transportOrigin}${target.pathname}${target.search}`;
  }

  private async send(method: Method, url: string, form: Form | undefined): Promise<SipacResponse> {
    const headers: Record<string, string> = { "User-Agent": USER_AGENT };
    if (form !== undefined) headers["Content-Type"] = FORM_CONTENT_TYPE;
    // Cookies are matched against the public URL, not the transport, so Secure cookies apply.
    const publicUrl = new URL(url);
    const cookie = this.cookies.header(publicUrl);
    if (cookie !== undefined) headers.Cookie = cookie;
    let response: Response;
    let body: ArrayBuffer;
    try {
      response = await fetch(this.transportUrl(url), {
        method,
        headers,
        body: form !== undefined ? encodeForm(form) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMilliseconds),
      });
      body = await response.arrayBuffer();
      this.cookies.extract(publicUrl, response.headers.getSetCookie());
    } catch (error) {
      throw new TransportError(`SIPAC request failed: ${(error as Error).message}`, undefined, { cause: error });
    }
    return {
      status: response.status,
      url,
      headers: response.headers,
      text: decodeBody(body, response.headers.get("content-type")),
    };
  }
}

export interface PublicProcessDict extends SipacProcess {
  schema_version: number;
  source: string;
}

/** Stable JSON contract shared by the SIPAC CLI and MCP tool. */
export function publicProcessToDict(process: SipacProcess): PublicProcessDict {
  return { schema_version: SCHEMA_VERSION, source: SOURCE, ...structuredClone(process) };
}

export interface PublicProcessSearchDict {
  schema_version: number;
  source: string;
  query: { type: string; value: string };
  pagination: { page: number; total_pages: number; total_results: number; returned_results: number; page_size: number };
  results: SipacProcessSearchPage["results"];
}

/** Stable JSON contract shared by SIPAC search CLI and MCP tool. */
export function publicProcessSearchToDict(page: SipacProcessSearchPage): PublicProcessSearchDict {
  return {
    schema_version: SCHEMA_VERSION,
    source: SOURCE,
    query: { type: page.query_type, value: page.query },
    pagination: {
      page: page.page,
      total_pages: page.total_pages,
      total_results: page.total_results,
      returned_results: page.results.length,
      page_size: SEARCH_PAGE_SIZE,
    },
    results: structuredClone(page.results),
  };
}
