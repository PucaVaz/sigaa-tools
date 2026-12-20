/**
 * Provisional UFCG profile: classic authentication, pending live onboarding.
 * Mirrors sigaa/institutions/ufcg.py.
 */
import { NavigationError } from "../../../core/src/domain/errors.js";
import type { Session } from "../http/session.js";
import { authenticatedPortal, hasLoginForm } from "../parsers/authentication.js";
import { performLogin } from "./auth-classic.js";
import { InstitutionProfile, type Navigator, type SlotTimes, urlsplit } from "./base.js";

export const HOST = "https://sigaa.ufcg.edu.br";
export const BASE = `${HOST}/sigaa`;
// Slot identifiers from the onboarding plan. Clock times await live confirmation;
// no guessed clock values are exported as calendar events.
export const SLOT_GRID: Readonly<Record<string, number>> = { M: 5, T: 5, N: 4 };
const CLASS_MINUTES = 50;
const LOGIN_PATHS = ["verTelaLogin.do", "logar.do"];

/** `{shift: {slot: "" for slot in slots}}`: slot ids with no confirmed clock time. */
export function unconfirmedSlots(grid: Readonly<Record<string, number>>): SlotTimes {
  return Object.fromEntries(Object.entries(grid).map(([shift, count]) => [
    shift,
    Object.fromEntries(Array.from({ length: count }, (_, index) => [index + 1, ""])),
  ]));
}

export const PROFILE = new InstitutionProfile({
  key: "ufcg",
  label: "UFCG (provisional)",
  host: HOST,
  logonUrl: `${BASE}/verTelaLogin.do`,
  portalEntryUrl: `${BASE}/portais/discente/discente.jsf`,
  portalActionUrl: `${BASE}/portais/discente/discente.jsf`,
  avaUrl: `${BASE}/ava/index.jsf`,
  curriculumEntryUrl: "",
  curriculumDataUrl: "",
  matriculaInstrucoesUrl: "",
  matriculaTurmasCurriculoUrl: "",
  authMarker: "dispatch=logOff",
  loginRedirectMarker: "verTelaLogin.do",
  keyringService: "sigaa-ufcg",
  slotTimes: unconfirmedSlots(SLOT_GRID),
  slotMinutes: CLASS_MINUTES,
  menuLabels: {},
  capabilities: new Set(),
  provisional: true,
});

export class UfcgNavigator implements Navigator {
  constructor(readonly profile: InstitutionProfile = PROFILE) {}

  login(session: Session): Promise<string> {
    return performLogin(session, this.profile);
  }

  looksLoggedOut(text: string, url = ""): boolean {
    const path = urlsplit(url).path;
    if (LOGIN_PATHS.some(suffix => path.endsWith(suffix))) return true;
    return hasLoginForm(text);
  }

  portalReached(text: string, url = ""): boolean {
    return authenticatedPortal(text, url, this.profile);
  }

  async portalMenuPost(): Promise<string> {
    throw new NavigationError("UFCG portal navigation requires live onboarding captures");
  }

  async enterTurma(): Promise<string> {
    throw new NavigationError("UFCG class navigation requires live onboarding captures");
  }

  async turmaMenuPost(): Promise<string> {
    throw new NavigationError("UFCG class menu requires live onboarding captures");
  }

  async openEvent(): Promise<string> {
    throw new NavigationError("UFCG event navigation requires live onboarding captures");
  }
}

export const NAVIGATOR = new UfcgNavigator();
