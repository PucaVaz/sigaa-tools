/**
 * Institution data and the navigation boundary shared by all SIGAA forks.
 * Mirrors sigaa/institutions/base.py.
 */
import { Capability, type SlotTimes } from "../../../core/src/domain/capabilities.js";
import {
  SsoRedirectError,
  UnsafeUrlError,
  UnsupportedFeatureError,
} from "../../../core/src/domain/errors.js";
import type { Turma } from "../../../core/src/domain/models.js";
import type { Session } from "../http/session.js";

export { Capability };
export type { SlotTimes };

export enum MenuLabel {
  GRADES = "grades",
  ENROLL = "enroll",
  TURMA_GRADES = "turma_grades",
  ATTENDANCE = "attendance",
  PLAN = "plan",
  PARTICIPANTS = "participants",
  HISTORICO = "historico",
  DECLARACAO_VINCULO = "declaracao_vinculo",
  ATESTADO = "atestado",
  EXTENSION_DOCS = "extension_docs",
  TASK_LIST = "task_list",
  OPPORTUNITIES = "opportunities",
}

export type AuthMode = "password" | "session";
export type MenuLabels = Readonly<Partial<Record<MenuLabel, string>>>;

const HTTPS_DEFAULT_PORT = 443;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

export interface InstitutionProfileFields {
  readonly key: string;
  readonly label: string;
  readonly host: string;
  readonly logonUrl: string;
  readonly portalEntryUrl: string;
  readonly portalActionUrl: string;
  readonly avaUrl: string;
  readonly curriculumEntryUrl: string;
  readonly curriculumDataUrl: string;
  readonly matriculaInstrucoesUrl: string;
  readonly matriculaTurmasCurriculoUrl: string;
  readonly authMarker: string;
  readonly loginRedirectMarker: string;
  readonly keyringService: string;
  readonly slotTimes: SlotTimes;
  readonly slotMinutes: number;
  readonly menuLabels: MenuLabels;
  readonly capabilities: ReadonlySet<Capability>;
  // Registered but not yet onboarded from live captures: selectable only with
  // --institution or SIGAA_INSTITUTION, never offered by the setup wizard.
  readonly provisional?: boolean;
  // "password" posts the username and password to SIGAA. "session" is for a
  // login behind single sign-on the tool cannot pass (e.g. reCAPTCHA): the
  // student logs in with a browser and the stored secret is that session's
  // Cookie header, never a password.
  readonly authMode?: AuthMode;
  // Cookies identifying an imported browser session. In session mode the
  // stored secret must carry them; in password mode a stored secret that
  // names them (`JSESSIONID=...`) is refused instead of sent.
  readonly sessionCookieNames?: ReadonlySet<string>;
  // Single sign-on hosts SIGAA bounces an expired session to. A redirect there
  // is never followed; it means the session is gone (stage `auth`).
  readonly ssoHosts?: ReadonlySet<string>;
  // Hosts SIGAA redirects file downloads to (a separate file server). They
  // pass the same HTTPS/port/credential checks as the main host.
  readonly fileHosts?: ReadonlySet<string>;
  // Charset the institution decodes form posts in. Only free text needs it:
  // ids, labels copied from a page and ViewState are ASCII in any charset.
  readonly formCharset?: string;
  /**
   * Test-only escape hatch: lets a profile whose host is `http://127.0.0.1:<port>`
   * reach a loopback mock server. Never set for a real institution.
   */
  readonly allowInsecureLoopback?: boolean;
}

/** The parts of a URL `urllib.parse.urlsplit` exposes, parsed the same way. */
export interface SplitUrl {
  readonly scheme: string;
  readonly netloc: string;
  readonly path: string;
  readonly query: string;
  readonly fragment: string;
  readonly hostname: string | null;
  readonly port: number | null;
  readonly username: string | null;
  readonly password: string | null;
}

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const MAX_PORT = 65535;

/** Python's `urlsplit`, including its `hostname`, `port` and credential views. */
export function urlsplit(url: string): SplitUrl {
  let rest = url.replace(/^[\x00-\x20]+/, "");
  let scheme = "";
  const schemeMatch = SCHEME_RE.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const end = rest.slice(2).search(/[/?#]/);
    netloc = end === -1 ? rest.slice(2) : rest.slice(2, end + 2);
    rest = end === -1 ? "" : rest.slice(end + 2);
  }
  let fragment = "";
  const hash = rest.indexOf("#");
  if (hash !== -1) {
    fragment = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
  }
  let query = "";
  const question = rest.indexOf("?");
  if (question !== -1) {
    query = rest.slice(question + 1);
    rest = rest.slice(0, question);
  }
  const at = netloc.lastIndexOf("@");
  const userinfo = at === -1 ? null : netloc.slice(0, at);
  const hostport = netloc.slice(at + 1);
  let hostname: string;
  let portText: string;
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    hostname = close === -1 ? hostport.slice(1) : hostport.slice(1, close);
    const after = close === -1 ? "" : hostport.slice(close + 1);
    portText = after.startsWith(":") ? after.slice(1) : "";
  } else {
    const colon = hostport.indexOf(":");
    hostname = colon === -1 ? hostport : hostport.slice(0, colon);
    portText = colon === -1 ? "" : hostport.slice(colon + 1);
  }
  let port: number | null = null;
  if (portText !== "") {
    if (!/^\d+$/.test(portText)) throw new UnsafeUrlError(scheme, hostname.toLowerCase() || null, null, "is not a valid URL");
    port = Number(portText);
    if (port > MAX_PORT) throw new UnsafeUrlError(scheme, hostname.toLowerCase() || null, null, "is not a valid URL");
  }
  let username: string | null = null;
  let password: string | null = null;
  if (userinfo !== null) {
    const colon = userinfo.indexOf(":");
    username = colon === -1 ? userinfo : userinfo.slice(0, colon);
    password = colon === -1 ? null : userinfo.slice(colon + 1);
  }
  return {
    scheme,
    netloc,
    path: rest,
    query,
    fragment,
    hostname: hostname ? hostname.toLowerCase() : null,
    port,
    username,
    password,
  };
}

export class InstitutionProfile implements InstitutionProfileFields {
  readonly key!: string;
  readonly label!: string;
  readonly host!: string;
  readonly logonUrl!: string;
  readonly portalEntryUrl!: string;
  readonly portalActionUrl!: string;
  readonly avaUrl!: string;
  readonly curriculumEntryUrl!: string;
  readonly curriculumDataUrl!: string;
  readonly matriculaInstrucoesUrl!: string;
  readonly matriculaTurmasCurriculoUrl!: string;
  readonly authMarker!: string;
  readonly loginRedirectMarker!: string;
  readonly keyringService!: string;
  readonly slotTimes!: SlotTimes;
  readonly slotMinutes!: number;
  readonly menuLabels!: MenuLabels;
  readonly capabilities!: ReadonlySet<Capability>;
  readonly provisional: boolean = false;
  readonly authMode: AuthMode = "password";
  readonly sessionCookieNames: ReadonlySet<string> = new Set();
  readonly ssoHosts: ReadonlySet<string> = new Set();
  readonly fileHosts: ReadonlySet<string> = new Set();
  readonly formCharset: string = "utf-8";
  readonly allowInsecureLoopback: boolean = false;

  constructor(fields: InstitutionProfileFields) {
    const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    Object.assign(this, defined);
    Object.freeze(this);
  }

  /** `dataclasses.replace`: a copy with some fields changed. */
  replace(changes: Partial<InstitutionProfileFields>): InstitutionProfile {
    return new InstitutionProfile({ ...this, ...changes });
  }

  require(capability: Capability): void {
    if (!this.capabilities.has(capability)) {
      throw new UnsupportedFeatureError(`${this.key}: unsupported feature ${capability}`);
    }
  }

  validateUrl(url: string): void {
    const target = urlsplit(String(url));
    const origin = urlsplit(this.host);
    if (target.hostname !== null && this.ssoHosts.has(target.hostname)) {
      throw new SsoRedirectError(target.hostname);
    }
    const reason = this.loopbackMockServer(origin)
      ? this.loopbackRefusal(target, origin)
      : this.refusal(target, origin);
    if (reason !== null) {
      throw new UnsafeUrlError(target.scheme, target.hostname, target.port, reason);
    }
  }

  private allowedHost(target: SplitUrl, origin: SplitUrl): boolean {
    return target.hostname === origin.hostname || (target.hostname !== null && this.fileHosts.has(target.hostname));
  }

  private refusal(target: SplitUrl, origin: SplitUrl): string | null {
    if (target.scheme !== "https") return "is not HTTPS";
    if (!this.allowedHost(target, origin)) return `is outside ${origin.hostname}`;
    if (target.port !== null && target.port !== HTTPS_DEFAULT_PORT) return "uses a non-default port";
    if (target.username || target.password) return "embeds credentials";
    return null;
  }

  private loopbackMockServer(origin: SplitUrl): boolean {
    return this.allowInsecureLoopback && origin.scheme === "http"
      && origin.hostname !== null && LOOPBACK_HOSTS.has(origin.hostname);
  }

  private loopbackRefusal(target: SplitUrl, origin: SplitUrl): string | null {
    if (target.scheme !== "http" && target.scheme !== "https") return "is not HTTP(S)";
    if (!this.allowedHost(target, origin)) return `is outside ${origin.hostname}`;
    if (target.port !== origin.port) return "uses an unexpected port";
    if (target.username || target.password) return "embeds credentials";
    return null;
  }
}

export interface Navigator {
  login(session: Session): Promise<string>;
  looksLoggedOut(text: string, url?: string): boolean;
  // Whether a page is the authenticated student portal. Forks land on different
  // pages and mark sign-out differently, so a replayed session is judged here.
  portalReached(text: string, url?: string): boolean;
  portalMenuPost(session: Session, portal: string, label: string): Promise<string>;
  enterTurma(session: Session, portal: string, turma: Turma): Promise<string>;
  turmaMenuPost(session: Session, principal: string, label: string): Promise<string>;
  openEvent(session: Session, portal: string, eventId: string): Promise<string>;
}

export interface Institution {
  readonly profile: InstitutionProfile;
  readonly navigator: Navigator;
}
