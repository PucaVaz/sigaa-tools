import assert from "node:assert/strict";
import { test } from "node:test";

import { CurriculumDataError, parseCurriculum } from "../../packages/sigaa-client/src/parsers/curriculum.js";
import { readFixture } from "../support/fixtures.js";

const FIXTURE = readFixture("curriculum.json");

test("parse_curriculum decodes UTF-8 bytes like text and rejects undecodable bytes", () => {
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(FIXTURE)]);
  assert.deepEqual(parseCurriculum(withBom), parseCurriculum(FIXTURE));
  assert.throws(() => parseCurriculum(new TextEncoder().encode("<html><body>login</body></html>")), CurriculumDataError);
  assert.throws(() => parseCurriculum(new Uint8Array([0xff, 0xfe, 0x7b])), CurriculumDataError);
});
