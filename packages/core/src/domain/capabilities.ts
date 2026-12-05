import { UnsupportedFeatureError } from "./errors.js";

// Mirrors sigaa/institutions/base.py Capability and each provider's profile
// data that store-backed features need (capabilities and class-time slots).

export enum Capability {
  CALENDAR = "calendar",
  PORTAL = "portal",
  NEWS = "news",
  MATERIALS = "materials",
  GRADES = "grades",
  ATTENDANCE = "attendance",
  PLAN = "plan",
  PARTICIPANTS = "participants",
  CLASSMATES = "classmates",
  TASKS = "tasks",
  ACTIVITY_TOPICS = "activity_topics",
  TASK_LIST = "task_list",
  CURRICULUM_JSON = "curriculum_json",
  MATRICULA = "matricula",
  EXTENSAO = "extensao",
  EXTENSION_SELECTION = "extension_selection",
  DOCUMENTS = "documents",
  SIPAC = "sipac",
}

export const DEFAULT_INSTITUTION = "ufpb";

export type SlotTimes = Readonly<Record<string, Readonly<Record<number, string>>>>;

export interface InstitutionCapabilities {
  key: string;
  capabilities: ReadonlySet<Capability>;
  slotTimes: SlotTimes;
  slotMinutes: number;
}

const CLASS_MINUTES = 50;

// UFPB clock times are an unconfirmed default carried over from the reference.
const UFPB_SLOT_TIMES: SlotTimes = {
  M: { 1: "07:00", 2: "07:50", 3: "08:50", 4: "09:40", 5: "10:40", 6: "11:30" },
  T: { 1: "13:00", 2: "13:50", 3: "14:50", 4: "15:40", 5: "16:40", 6: "17:30" },
  N: { 1: "18:30", 2: "19:20", 3: "20:20", 4: "21:10" },
};

/** Slot ids with no confirmed clock time: never exported as calendar events. */
function unconfirmedGrid(grid: Record<string, number>): SlotTimes {
  return Object.fromEntries(Object.entries(grid).map(([shift, count]) => [
    shift,
    Object.fromEntries(Array.from({ length: count }, (_, index) => [index + 1, ""])),
  ]));
}

const INSTITUTIONS: ReadonlyMap<string, InstitutionCapabilities> = new Map([
  ["ufpb", {
    key: "ufpb",
    capabilities: new Set(Object.values(Capability)),
    slotTimes: UFPB_SLOT_TIMES,
    slotMinutes: CLASS_MINUTES,
  }],
  ["ufcg", {
    key: "ufcg",
    capabilities: new Set<Capability>(),
    slotTimes: unconfirmedGrid({ M: 5, T: 5, N: 4 }),
    slotMinutes: CLASS_MINUTES,
  }],
  ["ufg", {
    key: "ufg",
    capabilities: new Set([
      Capability.PORTAL, Capability.NEWS, Capability.MATERIALS, Capability.GRADES,
      Capability.ATTENDANCE, Capability.PLAN, Capability.PARTICIPANTS,
    ]),
    slotTimes: unconfirmedGrid({ M: 6, T: 6, N: 5 }),
    slotMinutes: CLASS_MINUTES,
  }],
]);

export function institutionCapabilities(key?: string | null): InstitutionCapabilities {
  const institution = INSTITUTIONS.get(key || DEFAULT_INSTITUTION);
  if (!institution) throw new UnknownInstitutionError(key ?? "");
  return institution;
}

export function requireCapability(key: string, capability: Capability): void {
  if (!institutionCapabilities(key).capabilities.has(capability)) {
    throw new UnsupportedFeatureError(`${key}: unsupported feature ${capability}`);
  }
}

export class UnknownInstitutionError extends Error {
  constructor(key: string) {
    super(`unknown institution: '${key}'`);
    this.name = "UnknownInstitutionError";
  }
}
