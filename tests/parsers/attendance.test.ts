import { test } from "node:test";

import { parseAttendance } from "../../packages/sigaa-client/src/parsers/attendance.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { appendToBody, NEW_LAYOUT_PAGE, prependToBody, rotateFirstCell } from "./turma-html-edits.js";

const ID_TURMA = "369279";
const FREQUENCIA = readFixture("frequencia.html");
const FIXTURES = [
  "frequencia.html", "attendance_empty.html", "attendance_changed_markup.html",
  "auth_redirect.html", "portal.html", "turma.html",
];
const LOGIN_FIELDS = ["form:login", "user.login", "usuario"];

// Edits from tests/test_attendance.py and tests/test_parser_contract.py.
const EDITED: [string, string][] = [
  ["page without a map", "<html><body>nothing</body></html>"],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
  ["map without a table", FREQUENCIA.replace(/<table[\s\S]*<\/table>/, "")],
  ["map without rows", FREQUENCIA.replace(/<tr class="linha[\s\S]*?<\/tr>/g, "")],
  ["map without tbody", FREQUENCIA.replace(/<tbody>[\s\S]*<\/tbody>/, "")],
  ["table outside the map", prependToBody(
    FREQUENCIA, "<table><tbody><tr><td>menu</td></tr><tr><td>menu</td></tr></tbody></table>",
  )],
  ["single cell row", FREQUENCIA.replace("</tbody>", '<tr><td colspan="3">Aula não registrada</td></tr></tbody>')],
  ["reordered columns", rotateFirstCell(FREQUENCIA)],
  ["password confirmation field", appendToBody(
    FREQUENCIA, '<form id="confirmar"><input type="password" name="confirmar:senha"/></form>',
  )],
  ...LOGIN_FIELDS.map((field): [string, string] => [`login form ${field}`, appendToBody(
    FREQUENCIA, `<form><input type="text" name="${field}"/><input type="password" name="senha"/></form>`,
  )]),
];

function attendanceCase(name: string, html: string): ParityCase {
  return {
    name: `parse_attendance ${name}`,
    python: { call: "sigaa.parsers.attendance:parse_attendance", args: [html, ID_TURMA] },
    typescript: () => parseAttendance(html, ID_TURMA),
  };
}

test("attendance parser matches the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.map(name => attendanceCase(name, readFixture(name))),
    ...EDITED.map(([name, html]) => attendanceCase(name, html)),
  ]);
});
