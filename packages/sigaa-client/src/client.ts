/**
 * High-level SIGAA client: ties the session to parsers, returns domain models.
 * Mirrors sigaa/client.py.
 */
import { createHash } from "node:crypto";

import { Capability } from "../../core/src/domain/capabilities.js";
import { NavigationError, UnrecognizedPageError, WrongTurmaError } from "../../core/src/domain/errors.js";
import type {
  Attendance,
  ClassActivity,
  Classmate,
  CoursePlan,
  CurriculumStatus,
  Deadline,
  ExtensionOpportunity,
  ExtensionParticipation,
  ExtensionRegistration,
  ExtensionSelectionForm,
  Grade,
  Material,
  Message,
  MessageSummary,
  NewsItem,
  OpenTurma,
  Professor,
  Student,
  Turma,
  TurmaGrade,
} from "../../core/src/domain/models.js";
import {
  ATESTADO_MATRICULA,
  AcademicDocumentError,
  DECLARACAO_VINCULO,
  documentSpec,
  HISTORICO,
  validateAcademicDocument,
  type AcademicDocument,
} from "./documents.js";
import { pyStrip } from "./html/soup.js";
import type { HttpTimeout } from "./http/client.js";
import { encodeMultipart, type MultipartBody } from "./http/multipart.js";
import { AuthError, extractViewstate, type Page, Session, type UploadAnswer } from "./http/session.js";
import { type InstitutionProfile, MenuLabel, type Navigator } from "./institutions/base.js";
import { requireMailbox, withMailboxHost } from "./institutions/mailbox.js";
import { getInstitution } from "./institutions/registry.js";
import { parseAttendance } from "./parsers/attendance.js";
import { urljoin } from "./parsers/authentication.js";
import { CurriculumDataError, parseCurriculum } from "./parsers/curriculum.js";
import { parseExtensionParticipations } from "./parsers/extensao.js";
import { parseGrades, parseTurmaGrades } from "./parsers/grades.js";
import { buildDownloadPostback, filenameFor, parseMaterials } from "./parsers/materials.js";
import { parseOpenTurmas } from "./parsers/matricula.js";
import { buildOpenMessagePostback, parseMessage, parseMessageList } from "./parsers/messages.js";
import { buildBodyPostback, parseNewsBody, parseNewsList } from "./parsers/news.js";
import { parseClassmates, parseProfessors } from "./parsers/participantes.js";
import { parseCoursePlan } from "./parsers/plano.js";
import { buildMenuPostback, parseDeadlines, parseStudent, parseTurmas } from "./parsers/portal.js";
import {
  buildApplyPostback,
  buildRegistrationPostback,
  buildSearchPostback,
  parseOpportunities,
  parseRegistrationResult,
  parseSelectionForm,
} from "./parsers/selecao-extensao.js";
import { findProfessorAttachment, parseTarefaBody } from "./parsers/tarefa.js";
import {
  parseSubmissionAnswer,
  parseSubmissionForm,
  STATUS_SUBMITTED,
  STATUS_UNKNOWN,
  type SubmissionForm,
  type SubmissionStatus,
} from "./parsers/tarefa-submission.js";
import type { SubmissionFile } from "./services/task-submission.js";
import { parseTarefaList } from "./parsers/tarefa-list.js";
import { parseActivityTopics } from "./parsers/topicos.js";
import { CraUnavailableError, parseCraPdf } from "./parsers/transcript.js";
import { displayedTurmaCode } from "./parsers/turma-header.js";
import { casefold } from "./parsers/common.js";
import { KeyError, pyRepr, ValueError } from "./python.js";

// ViewState the Turma Virtual pages fall back to when they carry none.
const TURMA_VIEWSTATE = "j_id2";
const MATRICULA_SELECTION_FORM_RE = /<form id="([^"]+)"[^>]*>(?:(?!<\/form>).)*?name="selecaoTurmas"/s;
const MATRICULA_CONFIRM_FORM = "formBotoesSuperiores";
const CURRICULUM_ATTEMPTS = 2;
const DOCUMENT_ATTEMPTS = 2;

/** A missing mapping key, like Python's `KeyError`; its message is the key's repr. */
export { KeyError };

/** Python's `str()` of an optional text. */
function pyStr(value: string | null | undefined): string {
  return value === null || value === undefined ? "None" : value;
}

/**
 * Return `html` unless its header names a turma other than `turma`.
 *
 * A page with no turma header, or a turma with no known code, cannot be
 * checked and is left to its parser.
 */
function requireTurma(html: string, turma: Turma): string {
  const displayed = displayedTurmaCode(html);
  if (turma.code && displayed && casefold(displayed) !== casefold(turma.code)) {
    throw new WrongTurmaError(turma.code, displayed);
  }
  return html;
}

// SIGAA's accepted file types are not known; the name's extension carries the type.
const SUBMISSION_CONTENT_TYPE = "application/octet-stream";

/** A task upload ready to send: the form it came from and the task's detail rows. */
export interface PreparedSubmission {
  readonly url: string;
  readonly upload: MultipartBody;
  readonly form: SubmissionForm;
  readonly task: Record<string, string> | null;
}

export interface SubmissionOutcome {
  readonly status: SubmissionStatus;
  readonly messages: readonly string[];
  /** Why the outcome is unknown; null when SIGAA acknowledged the upload. */
  readonly reason: string | null;
}

function unknownOutcome(reason: string): SubmissionOutcome {
  return { status: STATUS_UNKNOWN, messages: [], reason };
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** The event page's detail rows, or null when only the upload form is recognizable. */
function taskDetails(html: string): Record<string, string> | null {
  try {
    return parseTarefaBody(html);
  } catch (error) {
    if (error instanceof UnrecognizedPageError) return null;
    throw error;
  }
}

export interface SigaaClientOptions {
  readonly timeout?: HttpTimeout;
  readonly institution?: string | null;
}

export class SigaaClient {
  readonly profile: InstitutionProfile;
  readonly navigator: Navigator;
  // Onboarding capture (onboard/features.ts) drives the same navigation steps
  // the reference's fetchers call on the client, so these members are not private.
  readonly session: Session;
  private portalHtml: string | null = null;
  private readonly spentPrincipals = new Set<string>();

  /** `sessionCookie` is for `fromSessionCookie` only, which passes no password. */
  constructor(username: string | null, password: string | null, options: SigaaClientOptions = {}, sessionCookie?: string) {
    const provider = getInstitution(options.institution);
    this.profile = provider.profile;
    this.navigator = provider.navigator;
    this.session = new Session(username, password, {
      timeout: options.timeout,
      profile: withMailboxHost(this.profile),
      navigator: this.navigator,
      sessionCookie,
    });
  }

  /**
   * A client that authenticates only by replaying an exported SIGAA session.
   *
   * It never holds or asks for a password, whatever the institution's own
   * login is: once SIGAA expires the session, every read fails with
   * `LoginRejectedError` and the student has to sign in again.
   */
  static fromSessionCookie(username: string, cookieHeader: string, options: SigaaClientOptions = {}): SigaaClient {
    return new SigaaClient(username, null, options, cookieHeader);
  }

  /**
   * Log in if needed and return the session's SIGAA cookies as a Cookie header.
   *
   * The result is a live credential for `fromSessionCookie`: store it
   * encrypted and never log it. Export again after use, since SIGAA may
   * rotate a cookie mid-session.
   */
  async exportSessionCookie(): Promise<string> {
    await this.portal();
    return this.session.exportCookieHeader();
  }

  async portal(): Promise<string> {
    if (this.portalHtml === null) this.portalHtml = await this.session.login();
    return this.portalHtml;
  }

  async getStudent(): Promise<Student> {
    this.profile.require(Capability.PORTAL);
    return parseStudent(await this.portal());
  }

  async listTurmas(): Promise<Turma[]> {
    this.profile.require(Capability.PORTAL);
    return parseTurmas(await this.portal());
  }

  /** Assessment/task deadlines (already present in the portal HTML). */
  async listDeadlines(): Promise<Deadline[]> {
    this.profile.require(Capability.PORTAL);
    return parseDeadlines(await this.portal());
  }

  async getGrades(): Promise<Grade[]> {
    this.profile.require(Capability.GRADES);
    const html = await this.portalMenuPost(this.menuLabel(MenuLabel.GRADES));
    return parseGrades(html);
  }

  /**
   * Extension participations and which of their documents can be issued now.
   *
   * Read-only: opens the 'Certificados e Declarações' page and never
   * triggers a declaration or certificate emission.
   */
  async listExtensionParticipations(): Promise<ExtensionParticipation[]> {
    this.profile.require(Capability.EXTENSAO);
    const html = await this.portalMenuPost(this.menuLabel(MenuLabel.EXTENSION_DOCS));
    return parseExtensionParticipations(html);
  }

  /**
   * Search the extension opportunities; return the results page HTML.
   *
   * Read-only. `year` defaults to the one SIGAA pre-fills (the current
   * year). The results page lists every extension action of that year, so
   * the answer is large and slow: give the client a generous timeout.
   */
  async searchExtensionOpportunities(year: number | null = null): Promise<string> {
    this.profile.require(Capability.EXTENSION_SELECTION);
    const searchPage = await this.portalMenuPost(this.menuLabel(MenuLabel.OPPORTUNITIES));
    const [action, fields] = buildSearchPostback(searchPage, year);
    return this.session.post(this.formUrl(action), fields);
  }

  /** Extension opportunities listed for a year. */
  async listExtensionOpportunities(
    year: number | null = null,
    resultsHtml: string | null = null,
  ): Promise<ExtensionOpportunity[]> {
    const html = resultsHtml || await this.searchExtensionOpportunities(year);
    return parseOpportunities(html);
  }

  /**
   * Open one opportunity's confirmation form; return its HTML.
   *
   * Nothing is submitted: this is the page a student reads before pressing
   * 'Registrar-se como Interessado'. Parse it with `parseSelectionForm`.
   */
  async openExtensionSelection(
    opportunityId: string,
    year: number | null = null,
    resultsHtml: string | null = null,
  ): Promise<string> {
    this.profile.require(Capability.EXTENSION_SELECTION);
    const html = resultsHtml || await this.searchExtensionOpportunities(year);
    const [action, fields] = buildApplyPostback(html, opportunityId);
    return this.session.post(this.formUrl(action), fields);
  }

  /** The extension action a confirmation form belongs to. */
  describeExtensionSelection(selectionHtml: string): ExtensionSelectionForm {
    return parseSelectionForm(selectionHtml);
  }

  /**
   * Press 'Registrar-se como Interessado' on a confirmation form.
   *
   * Writes to SIGAA: the student becomes a candidate in the action's
   * selection and the coordinator sees the qualifications text.
   */
  async registerExtensionInterest(
    selectionHtml: string,
    qualifications: string,
    lattesUrl: string | null = null,
  ): Promise<ExtensionRegistration> {
    this.profile.require(Capability.EXTENSION_SELECTION);
    if (!pyStrip(qualifications)) throw new ValueError("qualifications text is required by SIGAA");
    const [action, fields] = buildRegistrationPostback(
      selectionHtml, pyStrip(qualifications), pyStrip(lattesUrl || "") || null,
    );
    const receipt = await this.session.post(this.formUrl(action), fields, { charset: this.profile.formCharset });
    return parseRegistrationResult(receipt);
  }

  /** Absolute URL of a form action; the session refuses any other origin. */
  private formUrl(action: string): string {
    return urljoin(this.profile.host, action.split(";", 1)[0]);
  }

  /**
   * Navigate Portal -> Realizar Matrícula -> Iniciar Seleção; return the
   * 'Turmas Abertas do Currículo' page HTML.
   */
  async openMatriculaCurriculo(): Promise<string> {
    this.profile.require(Capability.MATRICULA);
    const intro = await this.portalMenuPost(this.menuLabel(MenuLabel.ENROLL));
    return this.session.post(this.profile.matriculaInstrucoesUrl, {
      form: "form",
      "form:btnIniciarSolicit": "x",
      "javax.faces.ViewState": extractViewstate(intro),
    });
  }

  /** Open sections offered for the student's curriculum. */
  async listOpenTurmas(curriculoHtml: string | null = null): Promise<OpenTurma[]> {
    const html = curriculoHtml || await this.openMatriculaCurriculo();
    return parseOpenTurmas(html);
  }

  /**
   * Add sections to the enrollment request (not yet confirmed).
   *
   * Returns the 'Turmas Selecionadas' page HTML; feedback messages on it
   * report which sections were accepted or rejected.
   */
  async selectMatriculaTurmas(turmaIds: string[], curriculoHtml: string | null = null): Promise<string> {
    this.profile.require(Capability.MATRICULA);
    const html = curriculoHtml || await this.openMatriculaCurriculo();
    const formMatch = MATRICULA_SELECTION_FORM_RE.exec(html);
    if (formMatch === null) throw new ValueError("selection form not found on the matrícula page");
    const form = formMatch[1];
    return this.session.post(this.profile.matriculaTurmasCurriculoUrl, {
      [form]: form,
      [`${form}:btaoSelecionarTurmas`]: `${form}:btaoSelecionarTurmas`,
      "javax.faces.ViewState": extractViewstate(html),
      selecaoTurmas: turmaIds,
    });
  }

  /**
   * Press CONFIRMAR MATRÍCULAS on the 'Turmas Selecionadas' page.
   *
   * Submits the enrollment request for processing. Returns the receipt
   * page HTML (contains the Solicitação de Matrícula number).
   */
  async confirmMatricula(selecionadasHtml: string): Promise<string> {
    this.profile.require(Capability.MATRICULA);
    const form = MATRICULA_CONFIRM_FORM;
    return this.session.post(
      this.profile.matriculaTurmasCurriculoUrl.replaceAll("turmas_curriculo.jsf", "turmas_selecionadas.jsf"),
      {
        [form]: form,
        [`${form}:botaoSubmissao`]: `${form}:botaoSubmissao`,
        "javax.faces.ViewState": extractViewstate(selecionadasHtml),
      },
    );
  }

  /** Return the official CRA recorded in the academic transcript (Decimal text). */
  async getCra(): Promise<string> {
    return parseCraPdf(await this.getHistoricoPdf());
  }

  /**
   * Return live curriculum progress and, by default, the official CRA.
   *
   * SIGAA renders a curriculum shell and then fetches its JSON payload. A
   * fresh login changes the active student context, so an invalid/auth
   * response retries the complete two-request flow once.
   */
  async getCurriculumStatus(options: { includeCra?: boolean } = {}): Promise<CurriculumStatus> {
    this.profile.require(Capability.CURRICULUM_JSON);
    let status: CurriculumStatus | null = null;
    for (let attempt = 0; attempt < CURRICULUM_ATTEMPTS; attempt++) {
      try {
        await this.session.get(this.profile.curriculumEntryUrl);
        const payload = await this.session.get(this.profile.curriculumDataUrl);
        status = parseCurriculum(payload);
        break;
      } catch (error) {
        if (!(error instanceof AuthError || error instanceof CurriculumDataError)) throw error;
        if (attempt === CURRICULUM_ATTEMPTS - 1) throw error;
        this.portalHtml = await this.session.login();
      }
    }
    if (status === null) throw new CurriculumDataError("Invalid curriculum response");
    if (options.includeCra === false) return { ...status, cra_source: "not_requested" };

    let cra: string;
    try {
      cra = await this.getCra();
    } catch (error) {
      if (error instanceof CraUnavailableError) return status;
      throw error;
    }
    return { ...status, cra, cra_source: "academic_transcript" };
  }

  /** Download the full academic transcript (Histórico) as a PDF. */
  async getHistoricoPdf(): Promise<Buffer> {
    return (await this.downloadAcademicDocument(HISTORICO)).content;
  }

  /** Download the current enrollment declaration as a PDF. */
  async getDeclaracaoVinculoPdf(): Promise<Buffer> {
    return (await this.downloadAcademicDocument(DECLARACAO_VINCULO)).content;
  }

  /** Download the enrollment certificate as printable HTML. */
  async getAtestadoMatriculaHtml(): Promise<Buffer> {
    return (await this.downloadAcademicDocument(ATESTADO_MATRICULA)).content;
  }

  /**
   * Download and validate one document exposed on the student portal.
   *
   * A session refresh changes the JSF component ids and ViewState.  If the
   * first response is an auth bounce or an unexpected page, log in once more
   * and rebuild the payload from the newly rendered portal before retrying.
   */
  async downloadAcademicDocument(kind: string): Promise<AcademicDocument> {
    this.profile.require(Capability.DOCUMENTS);
    const spec = documentSpec(kind);
    const menuLabel = this.menuLabel(spec.menu_label);
    for (let attempt = 0; ; attempt++) {
      const portal = await this.portal();
      const fields = buildMenuPostback(portal, menuLabel);
      if (fields === null) throw new NavigationError(`portal document menu item not found: ${pyRepr(menuLabel)}`);
      try {
        const download = await this.session.postDownload(this.profile.portalActionUrl, fields, { retryOnAuth: false });
        return validateAcademicDocument(kind, download.content, download.contentType, { profile: this.profile });
      } catch (error) {
        if (!(error instanceof AuthError || error instanceof AcademicDocumentError)) throw error;
        if (attempt === DOCUMENT_ATTEMPTS - 1) throw error;
        this.portalHtml = await this.session.login();
      }
    }
  }

  /** Click a portal sidebar menu item by its visible text via JSF postback. */
  async portalMenuPost(linkText: string): Promise<string> {
    return this.navigator.portalMenuPost(this.session, await this.portal(), linkText);
  }

  private menuLabel(label: MenuLabel): string {
    const text = this.profile.menuLabels[label];
    if (text === undefined) throw new KeyError(pyRepr(label));
    return text;
  }

  async enterTurma(turma: Turma): Promise<string> {
    try {
      return await this.enterTurmaOnce(turma);
    } catch (error) {
      if (!(error instanceof WrongTurmaError)) throw error;
      // After several Turma Virtual pages the cached portal ViewState goes
      // stale and SIGAA keeps answering with the previous turma. A newly
      // rendered portal carries a ViewState the server still honours.
      this.portalHtml = await this.session.get(this.profile.portalEntryUrl);
      return this.enterTurmaOnce(turma);
    }
  }

  private async enterTurmaOnce(turma: Turma): Promise<string> {
    const page = await this.navigator.enterTurma(this.session, await this.portal(), turma);
    return requireTurma(page, turma);
  }

  /**
   * Return a Principal page that is safe to build one postback from.
   *
   * A Turma Virtual postback consumes the server-side navigation state: the
   * session moves to the page that was opened, so a second postback built
   * from the same cached Principal page is answered with whatever turma the
   * session currently sits on -- silently returning another turma's content.
   * A cached page may therefore be used exactly once; every later postback
   * re-enters the turma first.
   */
  private async principalForPostback(turma: Turma, turmaHtml: string | null): Promise<string> {
    if (turmaHtml) {
      const digest = createHash("sha256").update(turmaHtml, "utf8").digest("hex");
      if (!this.spentPrincipals.has(digest)) {
        this.spentPrincipals.add(digest);
        return turmaHtml;
      }
    }
    return this.enterTurma(turma);
  }

  /**
   * Click a Turma Virtual (formMenu) menu item by its visible text.
   *
   * Pass `turmaHtml` (an already-fetched Principal page) to skip a redundant
   * `enterTurma` round-trip -- honoured only for the first postback built
   * from that page, see `principalForPostback`.
   */
  async turmaMenuPost(turma: Turma, linkText: string, turmaHtml: string | null = null): Promise<string> {
    const principal = await this.principalForPostback(turma, turmaHtml);
    const page = await this.navigator.turmaMenuPost(this.session, principal, linkText);
    return requireTurma(page, turma);
  }

  /** Per-turma grade report (Ver Notas), linked to the turma. */
  async getTurmaGrades(turma: Turma, turmaHtml: string | null = null): Promise<TurmaGrade | null> {
    this.profile.require(Capability.GRADES);
    const html = await this.turmaMenuPost(turma, this.menuLabel(MenuLabel.TURMA_GRADES), turmaHtml);
    return parseTurmaGrades(html, turma.id_turma);
  }

  /** Per-date attendance map (Frequência). */
  async getAttendance(turma: Turma, turmaHtml: string | null = null): Promise<Attendance | null> {
    this.profile.require(Capability.ATTENDANCE);
    const html = await this.turmaMenuPost(turma, this.menuLabel(MenuLabel.ATTENDANCE), turmaHtml);
    return parseAttendance(html, turma.id_turma);
  }

  /** Plano de Curso: class schedule (cronograma) and evaluation dates. */
  async getCoursePlan(turma: Turma, turmaHtml: string | null = null): Promise<CoursePlan | null> {
    this.profile.require(Capability.PLAN);
    const html = await this.turmaMenuPost(turma, this.menuLabel(MenuLabel.PLAN), turmaHtml);
    return parseCoursePlan(html, turma.id_turma);
  }

  /** Teaching staff of a turma (Participantes). */
  async listProfessors(turma: Turma, turmaHtml: string | null = null): Promise<Professor[]> {
    this.profile.require(Capability.PARTICIPANTS);
    const html = await this.turmaMenuPost(turma, this.menuLabel(MenuLabel.PARTICIPANTS), turmaHtml);
    return parseProfessors(html, turma.id_turma);
  }

  /** Names of the students enrolled in a turma (Participantes), read live. */
  async listClassmates(turma: Turma, turmaHtml: string | null = null): Promise<Classmate[]> {
    this.profile.require(Capability.CLASSMATES);
    const html = await this.turmaMenuPost(turma, this.menuLabel(MenuLabel.PARTICIPANTS), turmaHtml);
    return parseClassmates(html, turma.id_turma);
  }

  async listNews(turma: Turma, turmaHtml: string | null = null): Promise<NewsItem[]> {
    this.profile.require(Capability.NEWS);
    const html = turmaHtml || await this.enterTurma(turma);
    return parseNewsList(html, turma.id_turma);
  }

  async getNewsBody(turma: Turma, newsId: string, turmaHtml: string | null = null): Promise<string> {
    const html = await this.principalForPostback(turma, turmaHtml);
    const fields = buildBodyPostback(html, newsId, extractViewstate(html, TURMA_VIEWSTATE));
    if (fields === null) throw new NavigationError(`news body postback not found: ${pyRepr(newsId)}`);
    const bodyHtml = await this.session.postNavigation(this.profile.avaUrl, fields);
    return parseNewsBody(requireTurma(bodyHtml, turma));
  }

  /** Replay the portal deadline anchor's postback to render the event page. */
  async openEvent(eventId: string): Promise<string> {
    return this.navigator.openEvent(this.session, await this.portal(), eventId);
  }

  /**
   * Open a portal deadline event (tarefa/atividade) and scrape its details.
   *
   * The deadline's portal anchor carries the idTurma, so only the event id is
   * needed. Returns the detail rows as a dict. An event page without a detail
   * form (e.g. an avaliação) raises `UnrecognizedPageError`, and an event
   * that is no longer on the portal raises `NavigationError`.
   */
  async getTarefaBody(eventId: string): Promise<Record<string, string> | null> {
    return parseTarefaBody(await this.openEvent(eventId));
  }

  /**
   * Download a tarefa's teacher attachment (Arquivo do Professor).
   *
   * Returns [bytes, suggested filename], or null if the event has no
   * attachment. The filename falls back to the task's own name + extension.
   */
  async downloadTarefaAttachment(eventId: string): Promise<[Buffer, string] | null> {
    const html = await this.openEvent(eventId);
    const href = findProfessorAttachment(html);
    if (href === null) return null;
    const url = href.startsWith("http") ? href : this.profile.host + href;
    const download = await this.session.getDownload(url);
    const fields = parseTarefaBody(html) || {};
    const title = fields["Nome da Tarefa"] || `tarefa-${eventId}`;
    const filename = filenameFor(title, download.contentType, download.contentDisposition);
    return [download.content, filename];
  }

  /**
   * Open a tarefa's upload form and build its upload, sending nothing (TS-only).
   *
   * Read-only: the event page is opened like `getTarefaBody` does. A page that
   * is not one unambiguous upload form raises `SubmissionFormError`, and text
   * the form charset cannot store raises `ValueError`, both before any upload.
   */
  async prepareTaskSubmission(eventId: string, file: SubmissionFile): Promise<PreparedSubmission> {
    this.profile.require(Capability.TASKS);
    const html = await this.openEvent(eventId);
    const form = parseSubmissionForm(html);
    const url = this.formUrl(form.action);
    this.session.profile.validateUrl(url);
    const upload = encodeMultipart(form.fields, {
      field: form.fileField, filename: file.name, content: file.content, contentType: SUBMISSION_CONTENT_TYPE,
    }, this.profile.formCharset);
    return { url, upload, form, task: taskDetails(html) };
  }

  /**
   * Upload a prepared submission once (TS-only). WRITES TO SIGAA.
   *
   * Never throws once the upload has started and never retries it: whatever
   * went wrong after that point (a lost answer, an HTTP error, the login page,
   * an answer without SIGAA's success message) may have left the file stored,
   * so the outcome is `unknown` with the reason, never a failure.
   */
  async sendTaskSubmission(prepared: PreparedSubmission): Promise<SubmissionOutcome> {
    let answer: UploadAnswer;
    try {
      answer = await this.session.postUpload(prepared.url, prepared.upload);
    } catch (error) {
      return unknownOutcome(`no answer from SIGAA after the upload was sent (${errorSummary(error)})`);
    }
    if (answer.loggedOut) return unknownOutcome("SIGAA answered the upload with its login page");
    try {
      const parsed = parseSubmissionAnswer(answer.text);
      const reason = parsed.status === STATUS_SUBMITTED ? null : "SIGAA's answer did not carry its success message";
      return { ...parsed, reason };
    } catch (error) {
      return unknownOutcome(`SIGAA's answer could not be read (${errorSummary(error)})`);
    }
  }

  /** Assignments posted as Tópicos de Aula on the Principal page. */
  async listActivityTopics(turma: Turma, turmaHtml: string | null = null): Promise<ClassActivity[]> {
    this.profile.require(Capability.ACTIVITY_TOPICS);
    const html = turmaHtml || await this.enterTurma(turma);
    return parseActivityTopics(html, turma.id_turma);
  }

  /** Every tarefa on the class's Tarefas page, open or closed. */
  async listTarefas(turma: Turma, turmaHtml: string | null = null): Promise<ClassActivity[]> {
    this.profile.require(Capability.TASK_LIST);
    const html = await this.turmaMenuPost(turma, this.menuLabel(MenuLabel.TASK_LIST), turmaHtml);
    return parseTarefaList(html, turma.id_turma);
  }

  async listMaterials(turma: Turma, turmaHtml: string | null = null): Promise<Material[]> {
    this.profile.require(Capability.MATERIALS);
    const html = turmaHtml || await this.enterTurma(turma);
    return parseMaterials(html, turma.id_turma);
  }

  /** Download one uploaded material. Returns [bytes, suggested filename]. */
  async downloadMaterial(turma: Turma, materialId: string): Promise<[Buffer, string]> {
    const turmaHtml = await this.enterTurma(turma);
    const material = parseMaterials(turmaHtml, turma.id_turma).find(item => item.id === materialId);
    if (material === undefined || material.kind !== "file") {
      throw new ValueError(`downloadable material ${pyRepr(materialId)} not found in ${pyStr(turma.code)}`);
    }
    const fields = buildDownloadPostback(turmaHtml, materialId, extractViewstate(turmaHtml, TURMA_VIEWSTATE));
    if (fields === null) throw new ValueError(`could not build download request for material ${pyRepr(materialId)}`);
    const download = await this.session.postDownload(this.profile.avaUrl, fields);
    const filename = filenameFor(material.title, download.contentType, download.contentDisposition);
    return [download.content, filename];
  }

  /** Caixa Postal inbox (TS-only). */
  async listMessages(): Promise<MessageSummary[]> {
    return parseMessageList((await this.openInbox()).text);
  }

  /** One Caixa Postal message, opened from the inbox (TS-only). */
  async getMessage(messageId: string): Promise<Message> {
    const inbox = await this.openInbox();
    parseMessageList(inbox.text);
    const postback = buildOpenMessagePostback(inbox.text, messageId);
    if (postback === null) throw new NavigationError(`message not in the inbox: ${pyRepr(messageId)}`);
    const [action, fields] = postback;
    // The form posts to the mailbox host the redirect landed on, not to SIGAA.
    const html = await this.session.postNavigation(urljoin(inbox.url, action.split(";", 1)[0]), fields);
    return parseMessage(html, messageId);
  }

  /** Follow SIGAA's redirect into the mailbox system; the inbox is its landing page. */
  private async openInbox(): Promise<Page> {
    const mailbox = requireMailbox(this.profile.key);
    await this.portal();
    return this.session.getPage(urljoin(this.profile.host, mailbox.entryPath));
  }

  close(): void {
    this.session.close();
  }
}
