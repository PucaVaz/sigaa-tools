import assert from "node:assert/strict";
import { test } from "node:test";

import { parseDeadlines, parseStudent, parseTurmas } from "../../packages/sigaa-client/src/parsers/portal.js";
import { resolveVariant } from "../../packages/sigaa-client/src/parsers/variants.js";
import { readFixture } from "../support/fixtures.js";

const PORTAL = readFixture("portal.html");
const UFG = readFixture("ufg/portal.html");

test("portal variant names match the expected variants", () => {
  assert.equal(resolveVariant("student", UFG, parseStudent.variants).name, "ufg-student");
  assert.equal(resolveVariant("turmas", UFG, parseTurmas.variants).name, "ufg-turmas");
  assert.equal(resolveVariant("deadlines", UFG, parseDeadlines.variants).name, "ufg-deadlines");
  assert.equal(resolveVariant("student", PORTAL, parseStudent.variants).name, "beta-student");
  assert.equal(resolveVariant("turmas", PORTAL, parseTurmas.variants).name, "beta-turmas");
  assert.equal(resolveVariant("deadlines", PORTAL, parseDeadlines.variants).name, "beta-deadlines");
});
