/**
 * Which turma a Turma Virtual page says it shows.
 * Mirrors sigaa/parsers/turma_header.py.
 *
 * Regexes rather than a DOM parse: this runs on every turma page, some of them
 * 250 KB, only to read one short header.
 */

// Principal and every menu page: <p id="linkCodigoTurma" ...>GDSCO0055 - </p>
const HEADER_CODE_RE = /id="linkCodigoTurma"[^>]*>\s*([^<\s]+)\s*-/;
// Ver Notas with posted grades is a bare report with no Turma Virtual header:
// <h3>GDSCO0055 - INTRODUÇÃO AO ... - Turma: 01 (2026.2)</h3>. The trailing
// "- Turma:" keeps unrelated "<h3>Something - else</h3>" headings out.
const REPORT_CODE_RE = /<h3>\s*([^<\s]+)\s+-\s[^<]*?-\s*Turma:/;

/** Component code in the page's turma header, or null when it has none. */
export function displayedTurmaCode(html: string): string | null {
  for (const pattern of [HEADER_CODE_RE, REPORT_CODE_RE]) {
    const match = pattern.exec(html);
    if (match) return match[1];
  }
  return null;
}
