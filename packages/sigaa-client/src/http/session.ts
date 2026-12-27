/**
 * HTTP session: cookie jar, ViewState handling, transparent re-login + retry.
 *
 * SIGAA auth is JSF-stateless: a cookie jar (JSESSIONID + sigscookie) plus a
 * `javax.faces.ViewState` replayed on every postback. When a session expires the
 * server bounces requests back to `logon.jsf`; this layer detects that, logs in
 * again, and retries the call once.
 *
 * Mirrors sigaa/http.py.
 */
import { LoginRejectedError, SigaaError, STAGE_AUTH, type ErrorStage } from "../../../core/src/domain/errors.js";
import {
  parseCookieHeader,
  REPLAY_PATH,
  replayDomain,
  replaySessionCookie,
  SESSION_COOKIE_EXPIRED,
} from "../institutions/auth-session.js";
import type { InstitutionProfile, Navigator } from "../institutions/base.js";
import { compareCodePoints, pyRepr, ValueError } from "../python.js";
import { encodeText, UnicodeEncodeError } from "./charset.js";
import type { MultipartBody } from "./multipart.js";
import {
  DEFAULT_TIMEOUT_SECONDS,
  FORM_CONTENT_TYPE,
  HttpClient,
  type FormData,
  type HttpResponse,
  type HttpTimeout,
  realSleep,
  type Sleep,
  TransportError,
  urlencodeForm,
  USER_AGENT,
} from "./client.js";

export { FORM_CONTENT_TYPE, USER_AGENT };
export type { FormData };

// A connection that was never established sent nothing, so any request may retry it.
export const CONNECT_RETRIES = 2;
// Resends of a read-only request whose response was lost (timeout, dropped
// connection). Bounded: with the 30 s timeout a dead server costs one request
// at most (MAX_RESENDS + 1) timeouts before the run fails as `network`.
export const MAX_RESENDS = 2;
export const RESEND_BACKOFF_SECONDS = 1.0;

const VIEWSTATE_RE = /name="javax\.faces\.ViewState"[^>]*value="([^"]+)"/;
const DEFAULT_VIEWSTATE = "j_id1";
const HTML_CONTENT_TYPE = "text/html";

export function extractViewstate(html: string, fallback = DEFAULT_VIEWSTATE): string {
  const match = VIEWSTATE_RE.exec(html);
  return match ? match[1] : fallback;
}

/** Run an encoding in `charset`; text it cannot represent becomes a ValueError naming the characters. */
export function refusingUnstorableText<T>(charset: string, encode: () => T): T {
  try {
    return encode();
  } catch (error) {
    if (!(error instanceof UnicodeEncodeError)) throw error;
    const unsupported = [...new Set(error.unencodable)].sort(compareCodePoints);
    throw new ValueError(
      `text contains characters SIGAA cannot store (${charset}): ` + unsupported.map(pyRepr).join(" "),
    );
  }
}

/** URL-encode a form in `charset`, refusing text it cannot represent. */
export function encodeForm(data: FormData, charset: string): Buffer {
  return refusingUnstorableText(charset, () => Buffer.from(urlencodeForm(data, text => encodeText(text, charset)), "ascii"));
}

export class AuthError extends SigaaError {
  override readonly stage: ErrorStage = STAGE_AUTH;
}

/** A binary download: bytes plus the headers that name and type them. */
export interface Download {
  readonly content: Buffer;
  readonly contentType: string | null;
  readonly contentDisposition: string | null;
}

export interface SessionOptions {
  readonly profile: InstitutionProfile;
  readonly navigator: Navigator;
  /** A ready client (tests); the session still adds its URL guard to it. */
  readonly client?: HttpClient;
  readonly timeout?: HttpTimeout;
  readonly userAgent?: string;
  readonly sleep?: Sleep;
  /**
   * An exported SIGAA Cookie header to run on instead of a password. Such a
   * session replays it once and never logs in: when SIGAA expires it, every
   * request fails with `LoginRejectedError`.
   */
  readonly sessionCookie?: string;
}

/** A page's HTML and the URL it was finally served from. */
export interface Page {
  readonly text: string;
  readonly url: string;
}

interface Body {
  readonly data?: FormData;
  readonly content?: Buffer;
  /** Content-Type of `content`; a urlencoded form when omitted. */
  readonly contentType?: string;
}

/** What SIGAA answered an upload with, and whether that answer is the login page. */
export interface UploadAnswer extends Page {
  readonly loggedOut: boolean;
}

/** Stateful SIGAA session. Construct with credentials, then `login()`. */
export class Session {
  readonly profile: InstitutionProfile;
  readonly navigator: Navigator;
  readonly client: HttpClient;
  /** Whether a login has succeeded; requests sign in first while it is false. */
  authenticated = false;
  readonly #username: string | null;
  readonly #password: string | null;
  readonly #sessionCookie: string | null;
  // Set once the session cookie reached the portal; any later login means SIGAA dropped it.
  #replayed = false;
  private readonly sleep: Sleep;

  constructor(username: string | null, password: string | null, options: SessionOptions) {
    if (options.sessionCookie !== undefined && password !== null) {
      throw new ValueError("a session-cookie session holds no password");
    }
    this.profile = options.profile;
    this.navigator = options.navigator;
    this.#username = username;
    this.#password = password;
    this.#sessionCookie = options.sessionCookie ?? null;
    this.sleep = options.sleep ?? realSleep;
    this.client = options.client ?? new HttpClient({
      userAgent: options.userAgent ?? USER_AGENT,
      followRedirects: true,
      timeout: options.timeout ?? DEFAULT_TIMEOUT_SECONDS,
      connectRetries: CONNECT_RETRIES,
      sleep: this.sleep,
    });
    // Every request and redirect hop passes the institution's URL guard first.
    this.client.requestHooks.push(url => this.profile.validateUrl(url));
    if (this.#sessionCookie !== null) this.client.responseHooks.push(response => this.dropReplacedCookies(response));
  }

  /** Whether this session runs on an exported Cookie header instead of a password. */
  get cookieOnly(): boolean {
    return this.#sessionCookie !== null;
  }

  /** The stored credentials, for a navigator's login flow only. */
  get username(): string | null {
    return this.#username;
  }

  get password(): string | null {
    return this.#password;
  }

  /** Authenticate and return the rendered portal HTML. */
  async login(): Promise<string> {
    const portalHtml = this.#sessionCookie === null ? await this.navigator.login(this) : await this.replay(this.#sessionCookie);
    this.authenticated = true;
    return portalHtml;
  }

  /**
   * The SIGAA cookies this session holds, as a Cookie header value: those a
   * request to the student portal carries, one per name (the most specific
   * path wins, as SIGAA reads it). Cookies of other hosts and paths, such as
   * the mailbox system's, are left out. A live credential: never log it.
   */
  exportCookieHeader(): string {
    const seen = new Set<string>();
    const pairs: string[] = [];
    for (const cookie of this.client.cookies.matching(new URL(this.profile.portalEntryUrl))) {
      if (seen.has(cookie.name)) continue;
      seen.add(cookie.name);
      pairs.push(`${cookie.name}=${cookie.value}`);
    }
    return pairs.join("; ");
  }

  /**
   * Replay the session cookie, once. A second login means SIGAA bounced a
   * request of a live session to its login page: the session is gone, and
   * replaying the header again would only overwrite any cookie SIGAA rotated.
   */
  private async replay(sessionCookie: string): Promise<string> {
    if (this.#replayed) {
      this.authenticated = false;
      throw new LoginRejectedError(SESSION_COOKIE_EXPIRED);
    }
    const portalHtml = await replaySessionCookie(this, this.profile, sessionCookie);
    this.#replayed = true;
    return portalHtml;
  }

  /**
   * When SIGAA sets a replayed cookie again on another path, drop the
   * replayed copy, so requests carry only SIGAA's current value.
   */
  private dropReplacedCookies(response: HttpResponse): void {
    const sessionCookie = this.#sessionCookie;
    const domain = replayDomain(this.profile);
    if (sessionCookie === null || new URL(response.url).hostname !== domain) return;
    const setNames = new Set((response.headers.get("set-cookie") ?? []).map(line => line.split(";")[0].split("=")[0].trim()));
    if (setNames.size === 0) return;
    const jar = this.client.cookies;
    const portalCookies = jar.matching(new URL(this.profile.portalEntryUrl));
    for (const name of Object.keys(parseCookieHeader(sessionCookie))) {
      if (!setNames.has(name)) continue;
      const copies = portalCookies.filter(cookie => cookie.name === name);
      if (copies.length > 1) jar.delete(name, { domain, path: REPLAY_PATH });
    }
  }

  async get(url: string): Promise<string> {
    return (await this.request("GET", url, {}, true)).text;
  }

  /** GET a page and the URL it was served from after redirects. */
  async getPage(url: string): Promise<Page> {
    const response = await this.request("GET", url, {}, true);
    return { text: response.text, url: response.url };
  }

  /**
   * POST a JSF postback that only navigates (open a turma, click a menu).
   *
   * Unlike `post`, it is resent when the response is lost: SIGAA answers a
   * repeated navigation postback with the same page. Never use it for a form
   * that changes account state.
   */
  async postNavigation(url: string, data: FormData): Promise<string> {
    return (await this.request("POST", url, { data }, true)).text;
  }

  /**
   * POST form data. A list value repeats the key.
   *
   * Forms are encoded as UTF-8. Pass `charset` when the payload carries free
   * text and the institution decodes forms in another charset, otherwise every
   * accented character is stored as mojibake. Text the charset cannot
   * represent raises `ValueError` before any request.
   */
  async post(url: string, data: FormData, options: { charset?: string | null } = {}): Promise<string> {
    if (options.charset === undefined || options.charset === null) return (await this.request("POST", url, { data })).text;
    const content = encodeForm(data, options.charset);
    return (await this.request("POST", url, { content })).text;
  }

  /** POST expecting a binary download (e.g. a PDF). Re-logins if bounced. */
  async postBytes(url: string, data: FormData): Promise<Buffer> {
    return (await this.postDownload(url, data)).content;
  }

  /**
   * POST a binary download.
   *
   * Re-logins and retries once if the server bounces to an HTML login page.
   * Set `retryOnAuth: false` when the payload contains render-scoped JSF ids:
   * the caller must refresh the page and rebuild those fields instead.
   */
  async postDownload(url: string, data: FormData, options: { retryOnAuth?: boolean } = {}): Promise<Download> {
    if (!this.authenticated) await this.login();
    let response = (await this.client.request("POST", url, { data })).raiseForStatus();
    if (this.isHtml(response, true) && this.looksLoggedOut(response)) {
      if (options.retryOnAuth === false) {
        this.authenticated = false;
        throw new AuthError("session expired before download postback");
      }
      await this.login();
      response = (await this.client.request("POST", url, { data })).raiseForStatus();
      if (this.isHtml(response, true) && this.looksLoggedOut(response)) {
        this.authenticated = false;
        throw new AuthError("session lost and re-login did not restore it");
      }
    }
    return downloadOf(response);
  }

  /** GET a binary download. Re-logins and retries once if the server bounces to an HTML login page. */
  async getDownload(url: string): Promise<Download> {
    if (!this.authenticated) await this.login();
    let response = (await this.client.request("GET", url)).raiseForStatus();
    if (this.isHtml(response, false) && this.looksLoggedOut(response)) {
      await this.login();
      response = (await this.client.request("GET", url)).raiseForStatus();
    }
    return downloadOf(response);
  }

  /**
   * POST a file upload exactly once (TS-only).
   *
   * An upload changes account state, so unlike every other request it is
   * neither resent after a lost response nor replayed after a re-login: an
   * answer that looks logged out is returned as such, and every failure after
   * the request may have left propagates. Only a connection that was never
   * established is retried, by the HTTP client, because nothing was sent.
   */
  async postUpload(url: string, upload: MultipartBody): Promise<UploadAnswer> {
    if (!this.authenticated) await this.login();
    const response = await this.send("POST", url, { content: upload.body, contentType: upload.contentType });
    return { text: response.text, url: response.url, loggedOut: this.looksLoggedOut(response) };
  }

  close(): void {
    this.client.close();
  }

  private async request(method: string, url: string, body: Body, resendable = false): Promise<HttpResponse> {
    if (!this.authenticated) await this.login();
    const send = () => (resendable ? this.sendWithResends(method, url, body) : this.send(method, url, body));
    let response = await send();
    if (this.looksLoggedOut(response)) {
      await this.login();
      response = await send();
      if (this.looksLoggedOut(response)) {
        throw new AuthError("session lost and re-login did not restore it");
      }
    }
    return response;
  }

  private async sendWithResends(method: string, url: string, body: Body): Promise<HttpResponse> {
    for (let resend = 0; resend < MAX_RESENDS; resend++) {
      try {
        return await this.send(method, url, body);
      } catch (error) {
        if (!(error instanceof TransportError)) throw error;
        await this.sleep(RESEND_BACKOFF_SECONDS * 2 ** resend);
      }
    }
    return this.send(method, url, body);
  }

  private async send(method: string, url: string, body: Body): Promise<HttpResponse> {
    const response = body.content === undefined
      ? await this.client.request(method, url, { data: body.data })
      : await this.client.request(method, url, { content: body.content, headers: { "Content-Type": body.contentType ?? FORM_CONTENT_TYPE } });
    return response.raiseForStatus();
  }

  // The reference lowercases the type for POST downloads only; GET compares it as sent.
  private isHtml(response: HttpResponse, caseInsensitive: boolean): boolean {
    const contentType = response.header("content-type") ?? "";
    return (caseInsensitive ? contentType.toLowerCase() : contentType).startsWith(HTML_CONTENT_TYPE);
  }

  private looksLoggedOut(response: HttpResponse): boolean {
    return this.navigator.looksLoggedOut(response.text, response.url);
  }
}

function downloadOf(response: HttpResponse): Download {
  return {
    content: response.content,
    contentType: response.header("content-type"),
    contentDisposition: response.header("content-disposition"),
  };
}
