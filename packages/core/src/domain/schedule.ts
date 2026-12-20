// SIGAA schedule codes: <days><shift><slots> per token, e.g. "7M1 35N34" is
// Saturday morning slot 1 plus Tuesday/Thursday night slots 3-4.

export interface Schedule {
  raw: string;
  days: number[];
  shift: string;
  slots: number[];
}

const TOKEN = /(\d+)([MTN])(\d+)/g;
const DATE_RANGE = /\([^)]*\)/g;
const DAY_NAMES: Readonly<Record<number, string>> = { 2: "Seg", 3: "Ter", 4: "Qua", 5: "Qui", 6: "Sex", 7: "Sáb", 1: "Dom" };

export function decodeSchedule(raw: string | null | undefined): Schedule[] {
  if (!raw) return [];
  const cleaned = raw.replace(DATE_RANGE, " ");
  return [...cleaned.matchAll(TOKEN)].map(([, days, shift, slots]) => ({
    raw: `${days}${shift}${slots}`,
    days: [...days].map(Number),
    shift,
    slots: [...slots].map(Number),
  }));
}

export function dayName(day: number): string {
  return DAY_NAMES[day] ?? String(day);
}
