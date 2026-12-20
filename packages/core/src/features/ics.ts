import { Capability, institutionCapabilities, requireCapability } from "../domain/capabilities.js";
import type { InstitutionCapabilities } from "../domain/capabilities.js";
import type { StoredDeadline, Turma } from "../domain/models.js";
import { decodeSchedule } from "../domain/schedule.js";

// Port of sigaa/exporters/ics.py. Classes become weekly recurring events from
// the institution's slot table; deadlines become all-day events.

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

export interface CalendarOptions {
  institution: string;
  /** Anchor for the first weekly occurrence: the caller's local "today". */
  today: CalendarDate;
  termStart?: CalendarDate;
  year?: number;
}

const MINUTES_PER_DAY = 24 * 60;
const MS_PER_DAY = 86_400_000;
// SIGAA day digit -> (Monday-based weekday, ICS BYDAY token). 2=Mon .. 7=Sat, 1=Sun.
const DAY_MAP: Readonly<Record<number, [number, string]>> = {
  2: [0, "MO"], 3: [1, "TU"], 4: [2, "WE"], 5: [3, "TH"], 6: [4, "FR"], 7: [5, "SA"], 1: [6, "SU"],
};
const DAY_MONTH = /(\d{1,2})\/(\d{1,2})/g;

export function buildCalendar(turmas: Turma[], deadlines: StoredDeadline[], options: CalendarOptions): string {
  requireCapability(options.institution, Capability.CALENDAR);
  const profile = institutionCapabilities(options.institution);
  const anchor = options.termStart ?? options.today;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//sigaa-tools//PT-BR", "CALSCALE:GREGORIAN"];
  for (const turma of turmas) lines.push(...classEvents(turma, anchor, profile));
  for (const deadline of deadlines) lines.push(...deadlineEvent(deadline, options.year ?? anchor.year));
  lines.push("END:VCALENDAR");
  return `${lines.join("\r\n")}\r\n`;
}

function classEvents(turma: Turma, anchor: CalendarDate, profile: InstitutionCapabilities): string[] {
  const out: string[] = [];
  for (const session of decodeSchedule(turma.schedule_raw)) {
    const times = profile.slotTimes[session.shift];
    if (!times || !session.slots.length || !session.days.length) continue;
    const startClock = times[Math.min(...session.slots)];
    const endSlot = times[Math.max(...session.slots)];
    if (!startClock || !endSlot) continue;
    const start = parseClock(startClock);
    const end = (parseClock(endSlot) + profile.slotMinutes) % MINUTES_PER_DAY;
    for (const day of session.days) {
      const mapped = DAY_MAP[day];
      if (!mapped) continue;
      const first = nextWeekday(anchor, mapped[0]);
      const uid = `class-${turma.id_turma}-${session.shift}${day}${session.slots.join("")}@sigaa`;
      out.push(
        "BEGIN:VEVENT",
        `UID:${uid}`,
        `SUMMARY:${escapeText(turma.name)}`,
        `LOCATION:${escapeText(turma.room ?? "")}`,
        `DTSTART:${formatDate(first)}T${formatClock(start)}`,
        `DTEND:${formatDate(first)}T${formatClock(end)}`,
        `RRULE:FREQ=WEEKLY;BYDAY=${mapped[1]}`,
        "END:VEVENT",
      );
    }
  }
  return out;
}

function deadlineEvent(deadline: StoredDeadline, year: number): string[] {
  const due = lastDate(deadline.date, year);
  if (!due) return [];
  return [
    "BEGIN:VEVENT",
    `UID:deadline-${deadline.id}@sigaa`,
    `SUMMARY:[${deadline.kind}] ${escapeText(deadline.title ?? "")}`,
    `DTSTART;VALUE=DATE:${formatDate(due)}`,
    `DTEND;VALUE=DATE:${formatDate(addDays(due, 1))}`,
    "END:VEVENT",
  ];
}

/** The latest DD/MM in SIGAA's date text is the actual due date. */
function lastDate(text: string | null, year: number): CalendarDate | null {
  const matches = [...(text ?? "").matchAll(DAY_MONTH)];
  if (!matches.length) return null;
  const [, day, month] = matches[matches.length - 1];
  const candidate = { year, month: Number(month), day: Number(day) };
  return isValidDate(candidate) ? candidate : null;
}

function isValidDate({ year, month, day }: CalendarDate): boolean {
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

function toUtc({ year, month, day }: CalendarDate): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function fromUtc(date: Date): CalendarDate {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function addDays(date: CalendarDate, days: number): CalendarDate {
  return fromUtc(new Date(toUtc(date).getTime() + days * MS_PER_DAY));
}

function nextWeekday(start: CalendarDate, weekday: number): CalendarDate {
  const mondayBased = (toUtc(start).getUTCDay() + 6) % 7;
  return addDays(start, (weekday - mondayBased + 7) % 7);
}

function parseClock(clock: string): number {
  const [hour, minute] = clock.split(":").map(Number);
  return hour * 60 + minute;
}

function formatClock(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}${pad(minutes % 60)}00`;
}

function formatDate({ year, month, day }: CalendarDate): string {
  return `${String(year).padStart(4, "0")}${pad(month)}${pad(day)}`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function escapeText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\\;").replace(/\n/g, "\\n");
}
