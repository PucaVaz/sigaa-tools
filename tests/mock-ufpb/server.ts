/**
 * Deterministic loopback stand-in for SIGAA UFPB.
 *
 * Serves the sanitized fixtures for the exact URLs and JSF postbacks the
 * SigaaClient and UfpbNavigator issue (both the TypeScript port and, through
 * tests/support/python-mock-shim, the Python reference): the ALTCHA logon,
 * the portal, turma entry and Turma Virtual menu postbacks, news bodies, portal
 * menu pages, academic documents, events, material downloads and the
 * curriculum JSON. Like SIGAA it keeps the current turma in server-side state
 * and answers a Turma Virtual postback with whatever turma the session sits on.
 *
 * Nothing here leaves 127.0.0.1, and every recorded request has its secrets
 * (password, captcha answer, cookies) removed.
 */
import { createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

import { readFixture } from "../support/fixtures.js";
import { type Outcome, type RecordedRequest, type Reply, startServer } from "../support/loopback.js";
import {
  matriculaCurriculumPage,
  matriculaInstructionsPage,
  matriculaReceiptPage,
  matriculaSelectedPage,
  newsBodyPage,
  PORTAL_MENU,
  portalPage,
  principalPage,
  PUBLIC_AREA_PAGE,
  shellPage,
  syntheticPdf,
  TURMA_MENU,
  turmaScopedPage,
} from "./pages.js";

export const LOGON_PATH = "/sigaa/logon.jsf";
export const CHALLENGE_PATH = "/sigaa/gerarDesafioCaptcha";
export const PORTAL_ENTRY_PATH = "/sigaa/portal/discente/";
export const PORTAL_ACTION_PATH = "/sigaa/portais/discente/beta/discente.jsf";
export const AVA_PATH = "/sigaa/ava/index.jsf";
export const CURRICULUM_ENTRY_PATH = "/sigaa/portal/discente/integralizacao/";
export const CURRICULUM_DATA_PATH = "/sigaa/portal/discente/integralizacao/dados/";
export const MATRICULA_INSTRUCOES_PATH = "/sigaa/graduacao/matricula/instrucoes.jsf";
export const MATRICULA_TURMAS_CURRICULO_PATH = "/sigaa/graduacao/matricula/turmas_curriculo.jsf";
export const MATRICULA_TURMAS_SELECIONADAS_PATH = "/sigaa/graduacao/matricula/turmas_selecionadas.jsf";
export const EXTENSION_SEARCH_PATH = "/sigaa/graduacao/agregador_bolsa/busca.jsf";
export const EXTENSION_REGISTRATION_PATH = "/sigaa/extensao/DiscenteExtensao/inscricao_discente.jsf";
// The tarefa.html fixture links the teacher's attachment here.
export const TAREFA_ATTACHMENT_PATH = "/sigaa/verFoto";
// The upload form of tarefa_envio.html posts here (TS-only task submission).
export const TAREFA_SUBMISSION_PATH = "/sigaa/ava/TarefaTurma/enviarTarefa.jsf";
// Uploaded materials are redirected to the file server; on loopback it shares the origin.
export const FILE_HOST_PATH = "/arquivos/";
// Caixa Postal: SIGAA redirects to the mailbox system (sigadmin at UFPB) with a
// one-time key; on loopback the mailbox shares the origin.
export const MAILBOX_ENTRY_PATH = "/sigaa/abrirCaixaPostal.jsf";
export const MAILBOX_INBOX_PATH = "/cxpostal/verCaixadeEntrada.jsf";
export const MAILBOX_ACTION_PATH = "/cxpostal/caixa_postal.jsf";
const MAILBOX_PATH_PREFIX = "/cxpostal/";
const MAILBOX_COOKIE = "JSESSIONID_CXPOSTAL";
/** Where a dead session lands: /sigaa/portal/discente/ -> /sigaa/ -> /publico/. */
export const PUBLIC_AREA_PATH = "/publico/";
const SIGAA_ROOT_PATH = "/sigaa/";

const SESSION_COOKIE = "JSESSIONID";
// UFPB also sets this one at login; the mock only does when `sigscookie` is set.
const SIGSCOOKIE = "sigscookie";
const SECRET_FIELDS: ReadonlySet<string> = new Set(["form:senha", "altcha"]);
const VIEWSTATE = "javax.faces.ViewState";
const HTML = "text/html;charset=UTF-8";
const ALTCHA_ALGORITHM = "PBKDF2/SHA-256";
// Low cost keeps the proof-of-work cheap; the server still verifies it.
const DEFAULT_ALTCHA_COST = 10;
const ALTCHA_KEY_LENGTH = 32;
const ALTCHA_KEY_PREFIX = "00";
const ALTCHA_LIFETIME_SECONDS = 600;
const MILLISECONDS = 1000;
const COUNTER_BYTES = 4;
const RANDOM_HEX_BYTES = 16;
const HTTP_FOUND = 302;
const HTTP_SERVER_ERROR = 500;
const HTTP_NOT_FOUND = 404;

/** One request as the mock saw it, secrets removed. */
export interface MockRequest {
  readonly method: string;
  /** Path and query. */
  readonly path: string;
  /** Decoded form fields of a POST, in body order; empty for GET. */
  readonly fields: ReadonlyArray<readonly [string, string]>;
}

/** A fault injected into the first `times` requests that match. */
export interface Fault {
  readonly match: (request: MockRequest) => boolean;
  /** "drop" closes the socket unanswered; "500" answers HTTP 500. */
  readonly kind: "drop" | "500";
  readonly times?: number;
}

/** A multipart upload as the mock saw it (TS-only task submission). */
export interface MockUpload {
  readonly path: string;
  /** Text fields in body order, decoded as Latin-1 (the bytes the client sent). */
  readonly fields: ReadonlyArray<readonly [string, string]>;
  readonly fileField: string;
  /** The file name as sent, decoded as Latin-1. */
  readonly filename: string;
  readonly content: Buffer;
}

export interface MockTurma {
  readonly id: string;
  readonly code: string;
  /** Fixtures whose bodies make up the Principal page; the first carries the news panel. */
  readonly principal: readonly string[];
}

export interface NewsBody {
  /** A fixture with the body page, or a synthetic body. */
  readonly fixture?: string;
  readonly title?: string;
  readonly date?: string;
  readonly text?: string;
}

/** Fixture names of the single-purpose pages; override to serve another variant. */
export interface MockPages {
  logon: string;
  portal: string;
  grades: string;
  extensionDocs: string;
  opportunitiesSearch: string;
  opportunitiesResults: string;
  opportunitySelection: string;
  opportunityReceipt: string;
  tarefa: string;
  turmaGrades: string;
  attendance: string;
  plan: string;
  participants: string;
  tasks: string;
  atestado: string;
  /** Replaces the news part (first fixture) of every Principal page when set. */
  news: string | null;
  /** Replaces every other Principal part when set. */
  principalExtras: readonly string[] | null;
  /** Replaces every news body page when set. */
  newsBody: string | null;
  curriculum: string;
  /** Caixa Postal inbox and the page every listed message opens to (TS-only feature). */
  inbox: string;
  message: string;
  /** SIGAA's answer to a task upload (TS-only feature). */
  taskReceipt: string;
}

export interface MockUfpbOptions {
  /** Password the logon accepts; any non-empty one when omitted. */
  password?: string;
  /** Answer every login as SIGAA does for wrong credentials. */
  rejectLogin?: boolean;
  /**
   * The first session serves this many authenticated requests (the two of the
   * login's portal entry included), then expires.
   */
  expireAfter?: number;
  /** How an expired session answers: the logon page, or the public area redirect. */
  expiredResponse?: "logon" | "public";
  /** The next N turma entries keep answering with the turma the session sits on. */
  staleTurmaEntries?: number;
  faults?: readonly Fault[];
  /** Principal pages with the "Não há notícias cadastradas" panel. */
  emptyNews?: boolean;
  /** Serve the *_changed_markup variant of every parsed page. */
  changedMarkup?: boolean;
  pages?: Partial<MockPages>;
  turmas?: readonly MockTurma[];
  altchaCost?: number;
  /**
   * Keep the current turma per login, as SIGAA does, so parallel sessions do
   * not cross; by default one current turma is shared by every request.
   */
  perSessionTurma?: boolean;
  /** Serve these bytes as the Histórico acadêmico instead of the synthetic placeholder. */
  historicoPdf?: Buffer;
  /** Listen on this port (default: any free one), so separate runs can share an origin. */
  port?: number;
  /** Also set UFPB's `sigscookie` (Path=/) at login, as the real logon does. */
  sigscookie?: boolean;
  /**
   * After this many authenticated requests a session answers with a new
   * JSESSIONID (Path=/sigaa) and the old one stops working, as SIGAA may
   * rotate it mid-use.
   */
  rotateSessionAfter?: number;
}

/** What a scenario may change between two runs against the same mock. */
export interface MockUpdate {
  pages?: Partial<MockPages>;
  turmas?: readonly MockTurma[];
}

export interface MockState {
  /** Successful logins. */
  logins: number;
  /** Logins refused (bad captcha, credentials or `rejectLogin`). */
  rejectedLogins: number;
  /** The turma the session currently sits on (SIGAA's server-side navigation state). */
  currentTurma: string | null;
  staleTurmaEntries: number;
}

export interface MockUfpb {
  readonly origin: string;
  readonly requests: MockRequest[];
  /** The cookie names each request carried, in header order (never the values), one entry per request. */
  readonly sentCookieNames: string[][];
  /** Every multipart upload received, in order. */
  readonly uploads: MockUpload[];
  readonly state: MockState;
  /** Serve other pages or turmas from the next request on. */
  update(changes: MockUpdate): void;
  close(): Promise<void>;
}

export const DEFAULT_TURMAS: readonly MockTurma[] = [
  { id: "369279", code: "DSCO00022", principal: ["turma.html", "materials.html"] },
  { id: "369164", code: "1404138", principal: ["news_remote_class.html", "turma_topicos.html"] },
];

// turma.html lists these announcements without a body page; their bodies are synthetic.
const NEWS_BODIES: ReadonlyMap<string, NewsBody> = new Map([
  ["46214565", { title: "Feriado (04/06)", date: "03/06/2026 10:57", text: "Não haverá aula no feriado de 04/06." }],
  ["46003254", {
    title: "Alteração de data da primeira avaliação",
    date: "21/05/2026 11:44",
    text: "A primeira avaliação foi remarcada; confira o plano de curso.",
  }],
  ["90000001", { fixture: "news_remote_class_body.html" }],
]);

const DEFAULT_PAGES: MockPages = {
  logon: "ufpb_logon.html",
  portal: "portal.html",
  grades: "grades.html",
  extensionDocs: "extensao_documentos.html",
  opportunitiesSearch: "selecao_extensao_busca.html",
  opportunitiesResults: "selecao_extensao_resultados.html",
  opportunitySelection: "selecao_extensao_inscricao.html",
  opportunityReceipt: "selecao_extensao_sucesso.html",
  tarefa: "tarefa.html",
  turmaGrades: "vernotas.html",
  attendance: "frequencia.html",
  plan: "plano.html",
  participants: "participantes.html",
  tasks: "tarefas.html",
  atestado: "atestado_matricula.html",
  news: null,
  principalExtras: null,
  newsBody: null,
  curriculum: "curriculum.json",
  inbox: "caixa_postal_inbox.html",
  message: "caixa_postal_message.html",
  taskReceipt: "tarefa_envio_sucesso.html",
};

const CHANGED_MARKUP_PAGES: Partial<MockPages> = {
  grades: "grades_changed_markup.html",
  opportunitiesResults: "selecao_extensao_layout_alterado.html",
  tarefa: "task_changed_markup.html",
  turmaGrades: "turma_grades_changed_markup.html",
  attendance: "attendance_changed_markup.html",
  plan: "plan_changed_markup.html",
  participants: "classmates_changed_markup.html",
  tasks: "task_list_changed_markup.html",
  news: "news_changed_markup.html",
  principalExtras: ["materials_changed_markup.html", "activity_topics_changed_markup.html"],
  newsBody: "news_body_changed_markup.html",
  inbox: "caixa_postal_inbox_changed_markup.html",
};

const TURMA_MENU_PAGES: ReadonlyMap<string, keyof MockPages> = new Map([
  ["Ver Notas", "turmaGrades"],
  ["Frequência", "attendance"],
  ["Plano de Curso", "plan"],
  ["Participantes", "participants"],
  ["Tarefas", "tasks"],
]);

function percentDecode(text: string): Buffer {
  return Buffer.from(text.replace(/\+/g, " ").replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16))), "latin1");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** UTF-8 when the bytes are UTF-8, else Latin-1 (forms posted in the institution's cp1252). */
function decodeFormText(bytes: Buffer): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    return bytes.toString("latin1");
  }
}

/** `parse_qsl(body, keep_blank_values=True)`, decoded. */
export function decodeForm(body: Buffer): Array<[string, string]> {
  const text = body.toString("latin1");
  if (!text) return [];
  return text.split("&").filter(Boolean).map(pair => {
    const index = pair.indexOf("=");
    const [key, value] = index === -1 ? [pair, ""] : [pair.slice(0, index), pair.slice(index + 1)];
    return [decodeFormText(percentDecode(key)), decodeFormText(percentDecode(value))];
  });
}

const MULTIPART_RE = /^multipart\/form-data;\s*boundary=(.+)$/i;
const PART_NAME_RE = /\bname="([^"]*)"/;
const PART_FILENAME_RE = /\bfilename="([^"]*)"/;
const HEADER_END = "\r\n\r\n";

function isMultipart(request: RecordedRequest): boolean {
  return MULTIPART_RE.test(request.headers["content-type"] ?? "");
}

/** The text fields and the one file of a multipart body, or null if it is not one. */
function decodeMultipart(path: string, request: RecordedRequest): MockUpload | null {
  const boundary = MULTIPART_RE.exec(request.headers["content-type"] ?? "")?.[1];
  if (boundary === undefined) return null;
  const body = request.body.toString("latin1");
  const fields: [string, string][] = [];
  let file: { field: string; filename: string; content: Buffer } | null = null;
  for (const part of body.split(`--${boundary}`).slice(1, -1)) {
    const raw = part.slice("\r\n".length, -"\r\n".length);
    const split = raw.indexOf(HEADER_END);
    const headers = raw.slice(0, split);
    const value = raw.slice(split + HEADER_END.length);
    const name = PART_NAME_RE.exec(headers)?.[1] ?? "";
    const filename = PART_FILENAME_RE.exec(headers)?.[1];
    if (filename === undefined) fields.push([name, value]);
    else file = { field: name, filename, content: Buffer.from(value, "latin1") };
  }
  if (file === null) return null;
  return { path, fields, fileField: file.field, filename: file.filename, content: file.content };
}

function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function htmlReply(body: string, extra: Reply = {}): Reply {
  return { status: 200, ...extra, headers: { "Content-Type": HTML, ...(extra.headers ?? {}) }, body };
}

function redirectReply(location: string): Reply {
  return { status: HTTP_FOUND, headers: { Location: location }, body: "" };
}

interface Challenge {
  parameters: Record<string, string | number>;
  signature: string;
}

interface SessionRecord {
  served: number;
  expiresAfter: number | null;
  rotated: boolean;
}

export async function startMockUfpb(options: MockUfpbOptions = {}): Promise<MockUfpb> {
  const pages: MockPages = { ...DEFAULT_PAGES, ...(options.changedMarkup ? CHANGED_MARKUP_PAGES : {}), ...options.pages };
  if (options.emptyNews) pages.news = "news_empty.html";
  let turmas = options.turmas ?? DEFAULT_TURMAS;
  const turmaBySession = new Map<string, string | null>();
  const faults = (options.faults ?? []).map(fault => ({ ...fault, left: fault.times ?? 1 }));
  const signingKey = randomBytes(RANDOM_HEX_BYTES);
  const challenges = new Map<string, Challenge>();
  const sessions = new Map<string, SessionRecord>();
  const mailboxKeys = new Set<string>();
  const mailboxSessions = new Set<string>();
  const requests: MockRequest[] = [];
  const sentCookieNames: string[][] = [];
  // A Set-Cookie the current response must carry (a rotated session).
  let pendingSetCookie: string | null = null;
  const uploads: MockUpload[] = [];
  const state: MockState = {
    logins: 0,
    rejectedLogins: 0,
    currentTurma: null,
    staleTurmaEntries: options.staleTurmaEntries ?? 0,
  };
  let expiryPending = options.expireAfter !== undefined;
  let origin = "";

  function issueChallenge(): Challenge {
    const parameters = {
      algorithm: ALTCHA_ALGORITHM,
      cost: options.altchaCost ?? DEFAULT_ALTCHA_COST,
      expiresAt: Math.floor(Date.now() / MILLISECONDS) + ALTCHA_LIFETIME_SECONDS,
      keyLength: ALTCHA_KEY_LENGTH,
      keyPrefix: ALTCHA_KEY_PREFIX,
      nonce: randomBytes(RANDOM_HEX_BYTES).toString("hex"),
      salt: randomBytes(RANDOM_HEX_BYTES).toString("hex"),
    };
    const signature = createHmac("sha256", signingKey).update(JSON.stringify(parameters)).digest("hex");
    const challenge = { parameters, signature };
    challenges.set(signature, challenge);
    return challenge;
  }

  /** Verify the answer the way the server does: one derivation at the posted counter. */
  function captchaSolved(field: string | undefined): boolean {
    if (!field) return false;
    let payload: { challenge?: { signature?: string }; solution?: { counter?: number; derivedKey?: string } };
    try {
      payload = JSON.parse(Buffer.from(field, "base64").toString("utf8"));
    } catch {
      return false;
    }
    const challenge = challenges.get(payload.challenge?.signature ?? "");
    const counterValue = payload.solution?.counter;
    if (challenge === undefined || typeof counterValue !== "number") return false;
    challenges.delete(challenge.signature);
    const parameters = challenge.parameters;
    const counter = Buffer.alloc(COUNTER_BYTES);
    counter.writeUInt32BE(counterValue, 0);
    const key = pbkdf2Sync(
      Buffer.concat([Buffer.from(String(parameters.nonce), "hex"), counter]),
      Buffer.from(String(parameters.salt), "hex"),
      Number(parameters.cost),
      Number(parameters.keyLength),
      "sha256",
    ).toString("hex");
    return payload.solution?.derivedKey === key && key.startsWith(String(parameters.keyPrefix));
  }

  function handleLogin(fields: Map<string, string>): Reply {
    const password = fields.get("form:senha");
    const accepted = !options.rejectLogin
      && Boolean(fields.get("form:login"))
      && Boolean(password)
      && (options.password === undefined || password === options.password)
      && captchaSolved(fields.get("altcha"));
    if (!accepted) {
      state.rejectedLogins++;
      return htmlReply(readFixture(pages.logon));
    }
    state.logins++;
    state.currentTurma = null;
    const cookie = randomBytes(RANDOM_HEX_BYTES).toString("hex");
    sessions.set(cookie, { served: 0, expiresAfter: expiryPending ? options.expireAfter ?? null : null, rotated: false });
    turmaBySession.set(cookie, null);
    expiryPending = false;
    const setCookies = [`${SESSION_COOKIE}=${cookie}; Path=/sigaa; HttpOnly`];
    if (options.sigscookie) setCookies.push(`${SIGSCOOKIE}=${randomBytes(RANDOM_HEX_BYTES).toString("hex")}; Path=/`);
    // The real post-login redirect targets the deprecated classic portal over
    // plain HTTP; clients ignore it and enter through the portal entry URL.
    return {
      status: HTTP_FOUND,
      headers: {
        "Set-Cookie": setCookies.length === 1 ? setCookies[0] : setCookies,
        Location: `${origin}/sigaa/portais/discente/discente.jsf`,
      },
      body: "",
    };
  }

  /** Whether the request carries a live session; counts it against the expiry. */
  function authenticated(request: RecordedRequest): boolean {
    const cookie = cookieValue(request.headers.cookie, SESSION_COOKIE);
    const session = cookie === null ? undefined : sessions.get(cookie);
    if (session === undefined || cookie === null) return false;
    if (session.expiresAfter !== null && session.served >= session.expiresAfter) {
      sessions.delete(cookie);
      return false;
    }
    session.served++;
    if (options.rotateSessionAfter !== undefined && !session.rotated && session.served >= options.rotateSessionAfter) {
      rotateSession(cookie, session);
    }
    return true;
  }

  /** Move the session to a new JSESSIONID, sent with the current response; the old one dies. */
  function rotateSession(cookie: string, session: SessionRecord): void {
    const rotated = randomBytes(RANDOM_HEX_BYTES).toString("hex");
    sessions.delete(cookie);
    sessions.set(rotated, { ...session, rotated: true });
    turmaBySession.set(rotated, turmaBySession.get(cookie) ?? null);
    turmaBySession.delete(cookie);
    pendingSetCookie = `${SESSION_COOKIE}=${rotated}; Path=/sigaa; HttpOnly`;
  }

  function loggedOut(path: string): Reply {
    if (options.expiredResponse === "public" || path === PORTAL_ENTRY_PATH) {
      return redirectReply(`${origin}${SIGAA_ROOT_PATH}`);
    }
    return htmlReply(readFixture("auth_redirect.html"));
  }

  function turmaById(id: string | null): MockTurma | undefined {
    return turmas.find(turma => turma.id === id);
  }

  function principalOf(turma: MockTurma): string {
    const [news, ...extras] = turma.principal;
    return principalPage(turma.code, [pages.news ?? news, ...(pages.principalExtras ?? extras)]);
  }

  function enterTurma(id: string): Reply {
    const current = turmaById(state.currentTurma);
    if (state.staleTurmaEntries > 0 && current !== undefined && current.id !== id) {
      state.staleTurmaEntries--;
      return htmlReply(principalOf(current));
    }
    const turma = turmaById(id);
    if (turma === undefined) return htmlReply(portalPage(pages.portal));
    state.currentTurma = turma.id;
    return htmlReply(principalOf(turma));
  }

  function portalMenu(field: string): Reply | null {
    const label = PORTAL_MENU.find(([, name]) => name === field)?.[0];
    switch (label) {
      case "Minhas Notas": return htmlReply(readFixture(pages.grades));
      case "Realizar Matrícula": return htmlReply(matriculaInstructionsPage());
      case "Histórico acadêmico":
        if (options.historicoPdf !== undefined) {
          return { status: 200, headers: { "Content-Type": "application/pdf" }, body: options.historicoPdf };
        }
        return pdfReply("historico");
      case "Declaração de vínculo": return pdfReply("declaracao");
      case "Atestado de matrícula": return htmlReply(readFixture(pages.atestado));
      case "Certificados e Declarações": return htmlReply(readFixture(pages.extensionDocs));
      case "Inscrever-se em Seleção de Projeto de Ensino": return htmlReply(readFixture(pages.opportunitiesSearch));
      default: return null;
    }
  }

  function portalPostback(fields: Map<string, string>): Reply {
    if (fields.has("idTurma") && fields.has("id")) {
      return htmlReply(readFixture(pages.tarefa));
    }
    if (fields.has("idTurma")) return enterTurma(fields.get("idTurma") ?? "");
    for (const key of fields.keys()) {
      const reply = portalMenu(key);
      if (reply !== null) return reply;
    }
    return htmlReply(portalPage(pages.portal));
  }

  function newsBody(turma: MockTurma, newsId: string): Reply {
    if (pages.newsBody !== null) return htmlReply(turmaScopedPage(turma.code, readFixture(pages.newsBody)));
    const body = NEWS_BODIES.get(newsId);
    if (body === undefined) return htmlReply(principalOf(turma));
    const html = body.fixture !== undefined
      ? readFixture(body.fixture)
      : newsBodyPage(newsId, body.title ?? "", body.date ?? "", body.text ?? "");
    return htmlReply(turmaScopedPage(turma.code, html));
  }

  function avaPostback(fields: Map<string, string>): Reply {
    const turma = turmaById(state.currentTurma);
    if (turma === undefined) return htmlReply(shellPage("SIGAA - Turma Virtual"));
    if (fields.has("formMenu")) {
      const label = TURMA_MENU.find(([, field]) => fields.has(field))?.[0];
      const page = label === undefined ? undefined : TURMA_MENU_PAGES.get(label);
      if (page === undefined) return htmlReply(principalOf(turma));
      return htmlReply(turmaScopedPage(turma.code, readFixture(pages[page] as string)));
    }
    if (fields.has("formAva")) return redirectReply(`${origin}${FILE_HOST_PATH}${fields.get("id") ?? ""}`);
    if (fields.has("id")) return newsBody(turma, fields.get("id") ?? "");
    return htmlReply(principalOf(turma));
  }

  function extensionSearch(fields: Map<string, string>): Reply {
    const html = [...fields.keys()].some(key => key.startsWith("listagemResultado"))
      ? readFixture(pages.opportunitySelection)
      : readFixture(pages.opportunitiesResults);
    return htmlReply(html);
  }

  /**
   * The inbox form's postback. Like SIGAA, a post without the mark-message
   * select re-renders the inbox; a row's view link opens the message.
   */
  function mailboxPostback(fields: Map<string, string>): Reply {
    const inbox = readFixture(pages.inbox);
    const viewLink = [...fields.keys()].find(key => /^form:itens:\d+:verMsg$/.test(key));
    const messageId = fields.get("idMensagem") ?? "";
    const listed = viewLink !== undefined && inbox.includes(`'${viewLink}','idMensagem':'${messageId}'`);
    if (!fields.has("form:selectOpMarcarMsg") || !listed) return htmlReply(inbox);
    return htmlReply(readFixture(pages.message));
  }

  function mailboxEntry(): Reply {
    const key = randomBytes(RANDOM_HEX_BYTES).toString("hex");
    mailboxKeys.add(key);
    return redirectReply(`${origin}${MAILBOX_INBOX_PATH}?idUsuario=1&sistema=2&id=1&key=${key}`);
  }

  /**
   * The mailbox system keeps its own session, opened by the one-time key of
   * SIGAA's redirect; it never sees SIGAA's cookie (scoped to /sigaa).
   */
  function mailboxRoute(request: RecordedRequest, fields: Map<string, string>): Reply {
    const key = new URL(request.url).searchParams.get("key");
    if (request.path === MAILBOX_INBOX_PATH && key !== null && mailboxKeys.delete(key)) {
      const session = randomBytes(RANDOM_HEX_BYTES).toString("hex");
      mailboxSessions.add(session);
      return htmlReply(readFixture(pages.inbox), {
        headers: { "Set-Cookie": `${MAILBOX_COOKIE}=${session}; Path=/cxpostal; HttpOnly` },
      });
    }
    const session = cookieValue(request.headers.cookie, MAILBOX_COOKIE);
    if (session === null || !mailboxSessions.has(session)) return htmlReply(readFixture("auth_redirect.html"));
    if (request.path === MAILBOX_ACTION_PATH && request.method === "POST") return mailboxPostback(fields);
    return htmlReply(readFixture(pages.inbox));
  }

  function pdfReply(label: string): Reply {
    return { status: 200, headers: { "Content-Type": "application/pdf" }, body: syntheticPdf(label) };
  }

  function route(request: RecordedRequest, fields: Map<string, string>): Reply {
    const { method, path } = request;
    if (path === LOGON_PATH) return method === "POST" ? handleLogin(fields) : htmlReply(readFixture(pages.logon));
    if (path === CHALLENGE_PATH) {
      return { status: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(issueChallenge()) };
    }
    if (path === SIGAA_ROOT_PATH) return redirectReply(`${origin}${PUBLIC_AREA_PATH}`);
    if (path === PUBLIC_AREA_PATH) return htmlReply(PUBLIC_AREA_PAGE);
    if (path.startsWith(FILE_HOST_PATH)) {
      return { status: 200, headers: { "Content-Type": "application/pdf" }, body: syntheticPdf(`material ${path}`) };
    }
    if (path.startsWith(MAILBOX_PATH_PREFIX)) return mailboxRoute(request, fields);
    if (!authenticated(request)) return loggedOut(path);
    switch (path) {
      case PORTAL_ENTRY_PATH: return redirectReply(`${origin}${PORTAL_ACTION_PATH}`);
      case PORTAL_ACTION_PATH: return method === "POST" ? portalPostback(fields) : htmlReply(portalPage(pages.portal));
      case AVA_PATH: return avaPostback(fields);
      case CURRICULUM_ENTRY_PATH: return htmlReply(shellPage("SIGAA - Integralização"));
      case CURRICULUM_DATA_PATH:
        return { status: 200, headers: { "Content-Type": "application/json" }, body: readFixture(pages.curriculum) };
      case MATRICULA_INSTRUCOES_PATH: return htmlReply(matriculaCurriculumPage());
      case MATRICULA_TURMAS_CURRICULO_PATH: return htmlReply(matriculaSelectedPage());
      case MATRICULA_TURMAS_SELECIONADAS_PATH: return htmlReply(matriculaReceiptPage());
      case EXTENSION_SEARCH_PATH: return extensionSearch(fields);
      case MAILBOX_ENTRY_PATH: return mailboxEntry();
      case EXTENSION_REGISTRATION_PATH: return htmlReply(readFixture(pages.opportunityReceipt));
      case TAREFA_SUBMISSION_PATH: {
        const upload = method === "POST" ? decodeMultipart(path, request) : null;
        if (upload === null) return htmlReply(readFixture(pages.tarefa));
        uploads.push(upload);
        return htmlReply(readFixture(pages.taskReceipt));
      }
      case TAREFA_ATTACHMENT_PATH:
        return {
          status: 200,
          headers: { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="enunciado.pdf"' },
          body: syntheticPdf("tarefa attachment"),
        };
      default: return { status: HTTP_NOT_FOUND, headers: { "Content-Type": HTML }, body: "<html><body>404</body></html>" };
    }
  }

  const server = await startServer((raw: RecordedRequest): Outcome => {
    const form = raw.method === "POST" && !isMultipart(raw) ? decodeForm(raw.body) : [];
    const recorded: MockRequest = {
      method: raw.method,
      path: raw.target,
      fields: form.filter(([key]) => !SECRET_FIELDS.has(key)),
    };
    requests.push(recorded);
    sentCookieNames.push((raw.headers.cookie ?? "").split(";").map(part => part.trim().split("=")[0]).filter(Boolean));
    const fault = faults.find(candidate => candidate.left > 0 && candidate.match(recorded));
    if (fault !== undefined) {
      fault.left--;
      if (fault.kind === "drop") return "drop";
      return { status: HTTP_SERVER_ERROR, headers: { "Content-Type": HTML }, body: "<html><body>Erro</body></html>" };
    }
    const sessionCookie = options.perSessionTurma ? cookieValue(raw.headers.cookie, SESSION_COOKIE) : null;
    if (sessionCookie !== null) state.currentTurma = turmaBySession.get(sessionCookie) ?? null;
    try {
      pendingSetCookie = null;
      const reply = route(raw, new Map(form));
      if (pendingSetCookie === null) return reply;
      return { ...reply, headers: { ...(reply.headers ?? {}), "Set-Cookie": pendingSetCookie } };
    } catch (error) {
      // A mock bug must fail the test visibly, never leave the client waiting.
      return { status: HTTP_SERVER_ERROR, headers: { "Content-Type": "text/plain" }, body: `mock error: ${String(error)}` };
    } finally {
      if (sessionCookie !== null && sessions.has(sessionCookie)) turmaBySession.set(sessionCookie, state.currentTurma);
    }
  }, options.port);
  origin = server.origin;
  const update = (changes: MockUpdate) => {
    Object.assign(pages, changes.pages ?? {});
    if (changes.turmas) turmas = changes.turmas;
  };
  return { origin, requests, sentCookieNames, uploads, state, update, close: () => server.close() };
}

/** Match a request by method and path (path compared without the query). */
export function requestTo(method: string, path: string): (request: MockRequest) => boolean {
  return request => request.method === method && request.path.split("?")[0] === path;
}
