import assert from "node:assert/strict";
import { test } from "node:test";

import { parseCoursePlan } from "../../packages/sigaa-client/src/parsers/plano.js";
import { resolveVariant } from "../../packages/sigaa-client/src/parsers/variants.js";
import { readFixture } from "../support/fixtures.js";

const NO_PLAN = readFixture("ufg/plan_not_registered.html");

test("a class without a registered plan resolves to the not-registered variant", () => {
  assert.equal(resolveVariant("plan", NO_PLAN, parseCoursePlan.variants).name, "course-plan-not-registered");
});
