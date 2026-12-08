/**
 * Provisional UFG profile: CAS single sign-on with reCAPTCHA, pending live onboarding.
 *
 * UFG's SIGAA sends every login to CAS at sso.ufg.br, which enforces reCAPTCHA, so
 * the password form can never be submitted unattended. The student logs in with a
 * browser and stores the SIGAA session's Cookie header with
 * `sigaa login --institution ufg`; see docs/institutions/ufg.md.
 *
 * Mirrors sigaa/institutions/ufg.py.
 */
import { Capability } from "../../../core/src/domain/capabilities.js";
import { NavigationError } from "../../../core/src/domain/errors.js";
import type { Turma } from "../../../core/src/domain/models.js";
import { extractViewstate, type Session } from "../http/session.js";
import { authenticatedPortal, hasLoginForm } from "../parsers/authentication.js";
import { pyRepr } from "../python.js";
import { performLogin } from "./auth-session.js";
import { InstitutionProfile, MenuLabel, type Navigator, urlsplit } from "./base.js";
import { classMenuPostback, jscookMenuPostback } from "../parsers/portal.js";
import { unconfirmedSlots } from "./ufcg.js";

export const HOST = "https://sigaa.sistemas.ufg.br";
export const BASE = `${HOST}/sigaa`;
export const SSO_HOST = "sso.ufg.br";
// Slot identifiers only. Clock times await live confirmation; no guessed clock
// values are exported as calendar events.
export const SLOT_GRID: Readonly<Record<string, number>> = { M: 6, T: 6, N: 5 };
const CLASS_MINUTES = 50;
// A dead session on a portal page 302s to an empty expirada.jsp (observed live
// 2026-09-25), which has no form.
const LOGGED_OUT_PATHS = ["verTelaLogin.do", "logar.do", "expirada.jsp"];

export const PROFILE = new InstitutionProfile({
  key: "ufg",
  label: "UFG (provisional)",
  host: HOST,
  // 302s to CAS; kept for `sigaa onboard login-probe` and the bounce check.
  logonUrl: `${BASE}/verTelaLogin.do`,
  // Classic discente portal; a direct GET with a live session lands here with
  // no vínculo picker (live check 2026-09-25, docs/institutions/ufg.md).
  portalEntryUrl: `${BASE}/portais/discente/discente.jsf`,
  portalActionUrl: `${BASE}/portais/discente/discente.jsf`,
  avaUrl: `${BASE}/ava/index.jsf`,
  curriculumEntryUrl: "",
  curriculumDataUrl: "",
  matriculaInstrucoesUrl: "",
  matriculaTurmasCurriculoUrl: "",
  authMarker: "dispatch=logOff",
  loginRedirectMarker: "verTelaLogin.do",
  keyringService: "sigaa-ufg",
  slotTimes: unconfirmedSlots(SLOT_GRID),
  slotMinutes: CLASS_MINUTES,
  // GRADES is the portal's JSCook sidebar item; the rest are Turma Virtual
  // formMenu items (same labels as UFPB's).
  menuLabels: {
    [MenuLabel.GRADES]: "Minhas Notas",
    [MenuLabel.TURMA_GRADES]: "Ver Notas",
    [MenuLabel.ATTENDANCE]: "Frequência",
    [MenuLabel.PLAN]: "Plano de Curso",
    [MenuLabel.PARTICIPANTS]: "Participantes",
  },
  // Only what passed `sigaa onboard probe` on live UFG captures (2026-09-26).
  capabilities: new Set([
    Capability.PORTAL, Capability.NEWS, Capability.MATERIALS, Capability.GRADES,
    Capability.ATTENDANCE, Capability.PLAN, Capability.PARTICIPANTS,
  ]),
  provisional: true,
  authMode: "session",
  ssoHosts: new Set([SSO_HOST]),
});

export class UfgNavigator implements Navigator {
  constructor(readonly profile: InstitutionProfile = PROFILE) {}

  login(session: Session): Promise<string> {
    return performLogin(session, this.profile);
  }

  looksLoggedOut(text: string, url = ""): boolean {
    // A bounce to sso.ufg.br never gets here: the request guard raises
    // SsoRedirectError first.
    const path = urlsplit(url).path;
    if (LOGGED_OUT_PATHS.some(suffix => path.endsWith(suffix))) return true;
    return hasLoginForm(text);
  }

  portalReached(text: string, url = ""): boolean {
    return authenticatedPortal(text, url, this.profile);
  }

  async portalMenuPost(session: Session, portal: string, label: string): Promise<string> {
    const fields = jscookMenuPostback(portal, label);
    if (fields === null) throw new NavigationError(`portal menu item not found: ${pyRepr(label)}`);
    return session.post(this.profile.portalActionUrl, fields);
  }

  async enterTurma(session: Session, portal: string, turma: Turma): Promise<string> {
    // Replays the class row's own form_acessarTurmaVirtual* postback: the form
    // marker, the link's field, the hidden idTurma and the portal ViewState.
    if (!(turma.form_id && turma.field)) {
      throw new NavigationError(`class ${pyRepr(turma.id_turma)} has no portal form to replay`);
    }
    const fields = {
      [turma.form_id]: turma.form_id,
      [turma.field]: turma.field,
      idTurma: turma.id_turma,
      "javax.faces.ViewState": extractViewstate(portal),
    };
    return session.post(this.profile.portalActionUrl, fields);
  }

  async turmaMenuPost(session: Session, principal: string, label: string): Promise<string> {
    const fields = classMenuPostback(principal, label);
    if (fields === null) throw new NavigationError(`turma menu item not found: ${pyRepr(label)}`);
    return session.post(this.profile.avaUrl, fields);
  }

  async openEvent(): Promise<string> {
    throw new NavigationError("UFG event navigation requires live onboarding captures");
  }
}

export const NAVIGATOR = new UfgNavigator();
