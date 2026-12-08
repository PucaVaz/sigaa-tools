/**
 * UFPB endpoints and JSF beta-portal navigation.
 * Mirrors sigaa/institutions/ufpb.py.
 */
import { Capability } from "../../../core/src/domain/capabilities.js";
import {
  HTTPError,
  LoginRejectedError,
  MissingCredentialsError,
  NavigationError,
  UnrecognizedPageError,
} from "../../../core/src/domain/errors.js";
import type { Turma } from "../../../core/src/domain/models.js";
import {
  formFieldValue,
  parseChallenge,
  solveChallenge,
  type SolveChallengeOptions,
} from "../auth/altcha.js";
import type { HttpClient } from "../http/client.js";
import { extractViewstate, type Session } from "../http/session.js";
import { altchaWidget, urljoin } from "../parsers/authentication.js";
import { pageFingerprint } from "../parsers/common.js";
import { pyRepr } from "../python.js";
import { InstitutionProfile, MenuLabel, type Navigator, urlsplit } from "./base.js";
import { buildMenuPostback, findMenuField } from "../parsers/portal.js";
import { buildEventPostback } from "../parsers/tarefa.js";

export const HOST = "https://sigaa.ufpb.br";
export const BASE = `${HOST}/sigaa`;
export const LOGON_URL = `${BASE}/logon.jsf`;
// Entry point that 302-redirects to the fully rendered beta portal. A plain GET
// of the beta URL returns only a loading shell, so this slash-terminated classic
// URL is the reliable way in.
export const PORTAL_ENTRY_URL = `${BASE}/portal/discente/`;
// Form action used for in-portal JSF postbacks (entering a turma).
export const PORTAL_ACTION_URL = `${BASE}/portais/discente/beta/discente.jsf`;
// Curriculum-progress shell and the JSON request it issues after rendering.
export const CURRICULUM_ENTRY_URL = `${BASE}/portal/discente/integralizacao/`;
export const CURRICULUM_DATA_URL = `${BASE}/portal/discente/integralizacao/dados/`;
// Turma Virtual base; news bodies are fetched here.
export const AVA_URL = `${BASE}/ava/index.jsf`;

// Marker proving an authenticated page; absence means the session is dead.
export const AUTH_MARKER = "Sair do SIGAA";
// Substring of the URL we get bounced to when a session expires.
export const LOGIN_REDIRECT_MARKER = "logon.jsf";
// A dead session is redirected here (/sigaa/portal/discente/ -> /sigaa/ ->
// /publico/): a small public page with no login form and no logon.jsf link.
export const PUBLIC_AREA_PATH = "/publico";

export const KEYRING_SERVICE = "sigaa-ufpb";
export const SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set(["JSESSIONID"]);

// UFPB class-time slots. Day digits: 2=Mon .. 7=Sat. Shift: M/T/N.
// NOTE: clock times below are an UNCONFIRMED default; confirm against a turma's
// "Plano de Curso" before trusting them for calendar/ICS export.
export const SLOT_TIMES_UNCONFIRMED = {
  M: { 1: "07:00", 2: "07:50", 3: "08:50", 4: "09:40", 5: "10:40", 6: "11:30" },
  T: { 1: "13:00", 2: "13:50", 3: "14:50", 4: "15:40", 5: "16:40", 6: "17:30" },
  N: { 1: "18:30", 2: "19:20", 3: "20:20", 4: "21:10" },
} as const;
const CLASS_MINUTES = 50;

// Matrícula on-line (enrollment request) flow.
export const MATRICULA_INSTRUCOES_URL = `${BASE}/graduacao/matricula/instrucoes.jsf`;
export const MATRICULA_TURMAS_CURRICULO_URL = `${BASE}/graduacao/matricula/turmas_curriculo.jsf`;

// Pages are served as ISO-8859-1 and form posts are decoded the way browsers
// encode them for that label: Windows-1252 (an en dash arrives as 0x96).
export const FORM_CHARSET = "cp1252";

// Uploaded materials are served from a separate file server.
export const FILE_HOSTS: ReadonlySet<string> = new Set(["sig-arq.ufpb.br"]);

// The logon form's screen-size fields, which a browser fills in with script.
const SCREEN_WIDTH = "1280";
const SCREEN_HEIGHT = "800";
const TURMA_MENU_VIEWSTATE = "j_id2";

export const PROFILE = new InstitutionProfile({
  key: "ufpb",
  label: "UFPB",
  host: HOST,
  fileHosts: FILE_HOSTS,
  logonUrl: LOGON_URL,
  portalEntryUrl: PORTAL_ENTRY_URL,
  portalActionUrl: PORTAL_ACTION_URL,
  avaUrl: AVA_URL,
  curriculumEntryUrl: CURRICULUM_ENTRY_URL,
  curriculumDataUrl: CURRICULUM_DATA_URL,
  matriculaInstrucoesUrl: MATRICULA_INSTRUCOES_URL,
  matriculaTurmasCurriculoUrl: MATRICULA_TURMAS_CURRICULO_URL,
  authMarker: AUTH_MARKER,
  loginRedirectMarker: LOGIN_REDIRECT_MARKER,
  keyringService: KEYRING_SERVICE,
  slotTimes: SLOT_TIMES_UNCONFIRMED,
  slotMinutes: CLASS_MINUTES,
  menuLabels: {
    [MenuLabel.GRADES]: "Minhas Notas",
    [MenuLabel.ENROLL]: "Realizar Matrícula",
    [MenuLabel.TURMA_GRADES]: "Ver Notas",
    [MenuLabel.ATTENDANCE]: "Frequência",
    [MenuLabel.PLAN]: "Plano de Curso",
    [MenuLabel.PARTICIPANTS]: "Participantes",
    [MenuLabel.HISTORICO]: "Histórico acadêmico",
    [MenuLabel.DECLARACAO_VINCULO]: "Declaração de vínculo",
    [MenuLabel.ATESTADO]: "Atestado de matrícula",
    [MenuLabel.EXTENSION_DOCS]: "Certificados e Declarações",
    [MenuLabel.TASK_LIST]: "Tarefas",
    [MenuLabel.OPPORTUNITIES]: "Inscrever-se em Seleção de Projeto de Ensino",
  },
  capabilities: new Set(Object.values(Capability)),
  // The logon form's captcha is ALTCHA proof-of-work, which this tool solves
  // (auth/altcha.ts), so the classic password post works unattended again.
  authMode: "password",
  // Cookies identifying an imported browser session. In password mode a stored
  // secret naming them (`JSESSIONID=...`) is refused instead of sent.
  sessionCookieNames: SESSION_COOKIE_NAMES,
  formCharset: FORM_CHARSET,
});

export class UfpbNavigator implements Navigator {
  constructor(readonly profile: InstitutionProfile = PROFILE, private readonly solveOptions?: SolveChallengeOptions) {}

  login(session: Session): Promise<string> {
    return performLogin(session.client, session.username, session.password, this.profile, this.solveOptions);
  }

  looksLoggedOut(text: string, url = ""): boolean {
    if (isPublicArea(url)) return true;
    return !text.includes(this.profile.authMarker) && text.includes(this.profile.loginRedirectMarker);
  }

  portalReached(text: string, _url = ""): boolean {
    // The entry URL 302s to the beta portal, which links sign-out as /sigaa/logoff/
    // with no dispatch=logOff, so the shared authenticatedPortal check rejects it.
    return text.includes(this.profile.authMarker);
  }

  portalMenuPost(session: Session, portal: string, label: string): Promise<string> {
    const fields = buildMenuPostback(portal, label);
    if (fields === null) throw new NavigationError(`portal menu item not found: ${pyRepr(label)}`);
    return session.post(this.profile.portalActionUrl, fields);
  }

  enterTurma(session: Session, portal: string, turma: Turma): Promise<string> {
    const fields: Record<string, string> = {
      [String(turma.form_id)]: String(turma.form_id),
      [String(turma.field)]: String(turma.field),
      idTurma: turma.id_turma,
      "javax.faces.ViewState": extractViewstate(portal),
    };
    return session.postNavigation(this.profile.portalActionUrl, fields);
  }

  turmaMenuPost(session: Session, principal: string, label: string): Promise<string> {
    const field = findMenuField(principal, label);
    if (field === null) throw new NavigationError(`turma menu item not found: ${pyRepr(label)}`);
    const fields = {
      formMenu: "formMenu",
      [field]: field,
      "javax.faces.ViewState": extractViewstate(principal, TURMA_MENU_VIEWSTATE),
    };
    return session.postNavigation(this.profile.avaUrl, fields);
  }

  openEvent(session: Session, portal: string, eventId: string): Promise<string> {
    const fields = buildEventPostback(portal, eventId, extractViewstate(portal));
    if (fields === null) throw new NavigationError(`portal event not found: ${pyRepr(eventId)}`);
    return session.post(this.profile.portalActionUrl, fields);
  }
}

function isPublicArea(url: string): boolean {
  const path = urlsplit(url).path;
  return path === PUBLIC_AREA_PATH || path.startsWith(`${PUBLIC_AREA_PATH}/`);
}

/**
 * Authenticate and return the rendered portal HTML (with the turma list).
 *
 * The logon form carries an ALTCHA captcha: the challenge is fetched from the
 * widget's endpoint, solved (proof-of-work) and posted in its hidden field
 * alongside the credentials. Raises `LoginRejectedError` if the resulting
 * portal is not authenticated.
 */
export async function performLogin(
  client: HttpClient,
  username: string | null,
  password: string | null,
  profile: InstitutionProfile,
  solveOptions?: SolveChallengeOptions,
): Promise<string> {
  if (!username || !password) throw new MissingCredentialsError("missing SIGAA username or password");
  refuseBrowserSession(profile, password);
  const loginPage = (await client.get(profile.logonUrl)).raiseForStatus();
  const fields = {
    form: "form",
    "form:width": SCREEN_WIDTH,
    "form:height": SCREEN_HEIGHT,
    "form:login": username,
    "form:senha": password,
    "form:entrar": "Entrar",
    "javax.faces.ViewState": extractViewstate(loginPage.text),
    ...(await answerCaptcha(client, loginPage.text, loginPage.url, profile, solveOptions)),
  };
  // The post-login redirect targets the deprecated classic portal, whose
  // http->https hop drops a trailing slash and 404s. The session cookie is set
  // regardless, so the status of this response is irrelevant.
  try {
    await client.post(profile.logonUrl, { data: fields, followRedirects: false });
  } catch (error) {
    if (!(error instanceof HTTPError)) throw error;
  }
  // Enter via the slash-terminated classic URL, which 302s to the full beta
  // portal. A plain GET of the beta URL returns only a loading shell.
  const portal = (await client.get(profile.portalEntryUrl)).raiseForStatus();
  if (!portal.text.includes(profile.authMarker)) {
    throw new LoginRejectedError("login failed: SIGAA rejected the credentials or captcha");
  }
  return portal.text;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function namesCookie(secret: string, name: string): boolean {
  return new RegExp(`(?:^|[;:\\s])${escapeRegExp(name)}=`, "iu").test(secret);
}

/**
 * While the captcha was unsolved, students stored a browser session's Cookie
 * header in the password slot. It must be refused before any request. The
 * secret is searched for the cookie names instead of parsed: a header the
 * cookie parser rejects (a pasted header block, an odd third-party cookie)
 * would otherwise slip through and be posted as the password.
 */
export function refuseBrowserSession(profile: InstitutionProfile, password: string): void {
  if (profile.sessionCookieNames.size === 0) return;
  if ([...profile.sessionCookieNames].every(name => namesCookie(password, name))) {
    throw new MissingCredentialsError(
      `stored secret for ${profile.label} is a browser session Cookie header, `
        + "not a password; run `sigaa login` again and paste the password",
    );
  }
}

/**
 * Solve the login page's ALTCHA challenge; return its hidden form field.
 *
 * The page is expected to carry the widget; its absence means the login page
 * changed shape, which is never answered by posting a bare password.
 */
export async function answerCaptcha(
  client: HttpClient,
  loginHtml: string,
  pageUrl: string,
  profile: InstitutionProfile,
  solveOptions?: SolveChallengeOptions,
): Promise<Record<string, string>> {
  const widget = altchaWidget(loginHtml);
  if (widget === null) throw new UnrecognizedPageError("login", pageFingerprint(loginHtml));
  const url = urljoin(pageUrl, widget.challenge);
  profile.validateUrl(url);
  const response = (await client.get(url)).raiseForStatus();
  const challenge = parseChallenge(response.text);
  return { [widget.name]: formFieldValue(challenge, solveChallenge(challenge, solveOptions)) };
}

export const NAVIGATOR = new UfpbNavigator();
