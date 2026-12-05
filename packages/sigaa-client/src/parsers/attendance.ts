/**
 * Parse a turma's Frequência page (Mapa de Frequências).
 * Mirrors sigaa/parsers/attendance.py.
 */
import type { Attendance, AttendanceRecord } from "../../../core/src/domain/models.js";
import type { Element } from "../html/soup.js";
import { casefold, fold, type Soup } from "./common.js";
import { pageParser } from "./variants.js";

const TOTAL_RE = /Total de Faltas:\s*(\d+)/;
const JUSTIFIED_RE = /Total de Faltas Justificadas:\s*(\d+)/;
const MAX_RE = /M[áa]ximo de Faltas Permitido:\s*(\d+)/;
const MAP_LEGEND = "mapa de frequ";
const POSITIONAL_HEADERS = ["data", "situacao"];
const MIN_RECORD_CELLS = 2;
const JUSTIFIED_CELL = 2;

/** The fieldset under the 'Mapa de Frequências' legend; every read is scoped to it. */
function mapFieldset(soup: Soup): Element | null {
  const legend = soup.findAll("legend").find(candidate => fold(candidate.getText()).includes(MAP_LEGEND));
  return legend ? legend.findParent("fieldset") : null;
}

/**
 * A map without a table or without rows is the state the parser has always
 * accepted (nothing posted yet; not yet seen live). A table that labels its
 * columns must start with the two the positional reader relies on.
 */
function validMap(_result: Attendance | null, soup: Soup): boolean {
  const table = mapFieldset(soup)!.find("table");
  if (table === null) return true;
  const headers = table.select("th").map(th => fold(th.getText(" ", true)));
  return headers.length === 0 || POSITIONAL_HEADERS.every((label, index) => headers[index] === label);
}

/** Extract the attendance map. Returns null if the page has no map. */
export const parseAttendance = pageParser(
  "attendance",
  { matches: soup => mapFieldset(soup) !== null, validate: validMap, name: "frequency-map" },
  (soup: Soup, idTurma: string): Attendance | null => {
    const fieldset = mapFieldset(soup);
    if (fieldset === null) return null;

    const records: AttendanceRecord[] = [];
    const table = fieldset.find("table");
    if (table !== null) {
      for (const row of table.select("tbody tr")) {
        const cells = row.findAll("td").map(td => td.getText(" ", true));
        if (cells.length < MIN_RECORD_CELLS) continue;
        records.push({
          date: cells[0],
          status: cells[1],
          justified: cells.length > JUSTIFIED_CELL && casefold(cells[JUSTIFIED_CELL]).startsWith("sim"),
        });
      }
    }

    const text = fieldset.getText(" ", true);
    return {
      id_turma: idTurma,
      records,
      total_absences: matchedInt(TOTAL_RE, text),
      justified_absences: matchedInt(JUSTIFIED_RE, text),
      max_absences: matchedInt(MAX_RE, text),
    };
  },
);

function matchedInt(pattern: RegExp, text: string): number | null {
  const match = pattern.exec(text);
  return match ? Number.parseInt(match[1], 10) : null;
}
