/**
 * Parse the matrícula on-line pages: open sections and submission receipts.
 * Mirrors sigaa/parsers/matricula.py.
 */
import type { OpenTurma } from "../../../core/src/domain/models.js";
import { type Element, parseHtml, PY_WHITESPACE } from "../html/soup.js";
import { fold, type Soup } from "./common.js";
import { pageParser } from "./variants.js";

// Python's `\s` and `\b` are Unicode-aware.
const S = `[${PY_WHITESPACE}]`;
const W = "[\\p{L}\\p{N}_]";
const WHITESPACE_RUN_RE = new RegExp(`${S}+`, "gu");
// Component codes are alphanumeric (e.g. DINF00049, 1107202), not digits-only.
const COMPONENT_RE = new RegExp(`^\\*?${S}*([A-Z0-9]{7,9}) - (.+?)${S}*\\(([^)]+)\\)`, "u");
const LEVEL_RE = /^(\p{Nd}+º) Nível/u;
const SCHEDULE_RE = new RegExp(`(?<!${W})[2-7]+[MTN][1-6]+(?!${W})`, "u");
const REQUEST_NUMBER_RE = new RegExp(
  `Solicita[^${PY_WHITESPACE}]*o de Matr[^${PY_WHITESPACE}]*cula N[^${PY_WHITESPACE}]*${S}*(\\p{Nd}+)`, "u",
);
const PERMITTED_ICON_RE = /matricula_permitida/;
const MESSAGE_SELECTOR = "#painel-erros li, .info, .erros li, .aviso";
const FALLBACK_MARKERS = ["selecionadas com sucesso", "submetidas com sucesso", "não possui reserva"];
// Characters of context kept before a fallback marker.
const MARKER_CONTEXT = 120;

interface ComponentHeader {
  code: string;
  name: string;
  kind: string;
  allowed: boolean;
}

function squeeze(value: string): string {
  return value.replace(WHITESPACE_RUN_RE, " ");
}

function declaresNoOpenTurmas(soup: Soup): boolean {
  return fold(soup.getText()).includes("nao ha turmas abertas");
}

function sectionCheckboxes(soup: Soup): Element[] {
  return soup.select('input[name="selecaoTurmas"]');
}

function openTurma(checkbox: Element, row: Element, component: ComponentHeader, level: string | null): OpenTurma {
  const cells = row.findAll("td")
    .map(td => squeeze(td.getText(" ", true)))
    .filter(text => text && !text.startsWith("Essa turma"));
  const schedule = cells.find(text => SCHEDULE_RE.test(text)) ?? null;
  const turmaLabel = cells.find(text => text.startsWith("Turma")) ?? null;
  const capacity = cells.find(text => text.endsWith("alunos")) ?? null;
  const labelIndex = turmaLabel === null ? -1 : cells.indexOf(turmaLabel);
  const teachers = labelIndex >= 0 && labelIndex < cells.length - 1 ? cells[labelIndex + 1] : null;
  return {
    turma_id: checkbox.attr("value"),
    component_code: component.code,
    component_name: component.name,
    kind: component.kind,
    level,
    allowed: component.allowed,
    // The reservation flag lives in the checkbox id suffix.
    has_reservation: checkbox.attr("id").includes("temReservas"),
    turma_label: turmaLabel,
    teachers,
    schedule_raw: schedule,
    room: null,
    capacity,
  };
}

/** Open sections from the 'Turmas Abertas do Currículo' page. */
export const parseOpenTurmas = pageParser<[], OpenTurma[]>("matricula", {
  matches: soup => sectionCheckboxes(soup).length > 0 || declaresNoOpenTurmas(soup),
  empty: declaresNoOpenTurmas,
  validate: (result, soup) => result.length === sectionCheckboxes(soup).length,
  name: "enrollment-sections",
}, soup => {
  const turmas: OpenTurma[] = [];
  let level: string | null = null;
  let component: ComponentHeader | null = null;
  for (const row of soup.select("table tr")) {
    const text = squeeze(row.getText(" ", true));
    const levelMatch = LEVEL_RE.exec(text);
    if (levelMatch) {
      level = levelMatch[1];
      continue;
    }
    const checkbox = row.find("input", { attrs: { name: "selecaoTurmas" } });
    const componentMatch = COMPONENT_RE.exec(text);
    if (componentMatch && !checkbox) {
      const allowed = row.find("img", { attrs: { src: PERMITTED_ICON_RE } }) !== null;
      component = { code: componentMatch[1], name: componentMatch[2], kind: componentMatch[3], allowed };
      continue;
    }
    if (checkbox && component) turmas.push(openTurma(checkbox, row, component, level));
  }
  return turmas;
});

/** Python's `flat[max(0, index - 120) : index + len(marker)]`, counted in code points. */
function markerContext(flat: string, marker: string): string | null {
  const index = flat.indexOf(marker);
  if (index === -1) return null;
  const chars = Array.from(flat);
  const start = Array.from(flat.slice(0, index)).length;
  return chars.slice(Math.max(0, start - MARKER_CONTEXT), start + Array.from(marker).length).join("");
}

/** User-facing feedback messages (accepted/rejected selections, receipts). */
export function parseMessages(html: string): string[] {
  const soup = parseHtml(html);
  const messages: string[] = [];
  for (const panel of soup.select(MESSAGE_SELECTOR)) {
    const text = squeeze(panel.getText(" ", true));
    if (text) messages.push(text);
  }
  if (messages.length === 0) {
    const flat = squeeze(soup.getText(" ", true));
    for (const marker of FALLBACK_MARKERS) {
      const context = markerContext(flat, marker);
      if (context !== null) messages.push(context);
    }
  }
  return messages;
}

/** The Solicitação de Matrícula number from the confirmation page. */
export function parseRequestNumber(html: string): string | null {
  const flat = squeeze(parseHtml(html).getText(" ", true));
  return REQUEST_NUMBER_RE.exec(flat)?.[1] ?? null;
}
