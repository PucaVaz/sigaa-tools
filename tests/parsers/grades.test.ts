import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGrades, parseTurmaGrades } from "../../packages/sigaa-client/src/parsers/grades.js";
import { resolveVariant } from "../../packages/sigaa-client/src/parsers/variants.js";
import { readFixture } from "../support/fixtures.js";

const GRADES = readFixture("grades.html");
const NOT_POSTED = readFixture("turma_grades_not_posted.html");

function rotateFirstCell(html: string): string {
  return html.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/g, row => {
    const cells = row.match(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/g);
    if (!cells || cells.length < 2) return row;
    const rotated = [...cells.slice(1), cells[0]];
    let index = 0;
    return row.replace(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/g, () => rotated[index++]);
  });
}

test("grade report variants are chosen by their headers", () => {
  assert.equal(resolveVariant("grades", GRADES, parseGrades.variants).name, "ufpb-16col");
  assert.equal(resolveVariant("grades", rotateFirstCell(GRADES), parseGrades.variants).name, "grade-headers");
  assert.equal(resolveVariant("turma_grades", NOT_POSTED, parseTurmaGrades.variants).name, "grades-not-posted");
});
