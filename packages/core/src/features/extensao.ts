/**
 * Shared JSON-safe presentation of extension data (CLI and MCP).
 * Mirrors sigaa/extensao.py.
 */
import type {
  ExtensionOpportunity,
  ExtensionParticipation,
  ExtensionRegistration,
  ExtensionSelectionForm,
} from "../domain/models.js";

export const KIND_TEAM_MEMBER = "team_member";
export const KIND_AUDIENCE = "audience";
export const KIND_EXTENSION_STUDENT = "extension_student";

export const PARTICIPATION_KINDS = [KIND_TEAM_MEMBER, KIND_AUDIENCE, KIND_EXTENSION_STUDENT] as const;
// The opportunity search answers with every extension action of the year in one
// page (about 3 MB at UFPB), which SIGAA can take over a minute to render.
export const OPPORTUNITY_SEARCH_TIMEOUT_SECONDS = 240.0;

const PREVIEW_STATUS = "preview";
// Python's str.split() whitespace; core cannot import the HTML helpers.
const PY_WHITESPACE_RE = /[\t\n\x0b\x0c\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const NON_ASCII_RE = /[^\x00-\x7f]/g;

function pySplit(value: string): string[] {
  return value.split(PY_WHITESPACE_RE).filter(part => part !== "");
}

/**
 * Private copy of the parsers' `fold` (accent- and case-insensitive text),
 * since core stays free of the sigaa-client package.
 */
function fold(value: string): string {
  // \x96 is the Windows-1252 en dash that SIGAA emits as the reference &#150;.
  const cleaned = pySplit(value.replace(/\x96/g, "–").normalize("NFKC")).join(" ");
  return cleaned.normalize("NFKD").replace(NON_ASCII_RE, "").toLowerCase();
}

export interface ParticipationsDict {
  participations: ExtensionParticipation[];
  counts: Record<string, number>;
}

/** Return the stable JSON contract shared by CLI and MCP. */
export function participationsToDict(participations: readonly ExtensionParticipation[]): ParticipationsDict {
  const counts: Record<string, number> = Object.fromEntries(PARTICIPATION_KINDS.map(kind => [kind, 0]));
  for (const participation of participations) counts[participation.kind] = (counts[participation.kind] ?? 0) + 1;
  counts.declarations_available = participations.filter(p => p.declaration_available).length;
  counts.certificates_available = participations.filter(p => p.certificate_available).length;
  return { participations: participations.map(p => ({ ...p })), counts };
}

/**
 * Opportunities whose title contains every word of the query.
 *
 * Matching ignores case and accents; an empty query keeps everything.
 */
export function filterOpportunities(
  opportunities: readonly ExtensionOpportunity[],
  query: string | null | undefined,
): ExtensionOpportunity[] {
  const words = pySplit(fold(query || ""));
  return opportunities.filter(o => words.every(word => fold(o.title).includes(word)));
}

export interface OpportunitiesDict {
  query: string | null;
  listed: number;
  matched: number;
  opportunities: ExtensionOpportunity[];
}

/** Return the stable JSON contract shared by CLI and MCP. */
export function opportunitiesToDict(
  opportunities: readonly ExtensionOpportunity[],
  options: { listed: number; query: string | null | undefined },
): OpportunitiesDict {
  return {
    query: options.query || null,
    listed: options.listed,
    matched: opportunities.length,
    opportunities: opportunities.map(o => ({ ...o })),
  };
}

export interface SelectionDict {
  action: ExtensionSelectionForm;
  submitted: boolean;
  status: string;
  messages: string[];
}

/** One selection attempt: the action and, once submitted, SIGAA's answer. */
export function selectionToDict(
  form: ExtensionSelectionForm,
  registration: ExtensionRegistration | null,
): SelectionDict {
  return {
    action: { ...form },
    submitted: registration !== null,
    status: registration ? registration.status : PREVIEW_STATUS,
    messages: registration ? [...registration.messages] : [],
  };
}
