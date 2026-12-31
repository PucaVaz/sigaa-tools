import assert from "node:assert/strict";
import { test } from "node:test";

import { ParseError } from "../../packages/core/src/domain/errors.js";
import { CraUnavailableError, TranscriptParseError } from "../../packages/sigaa-client/src/parsers/transcript.js";

test("transcript errors keep the expected hierarchy", () => {
  assert.ok(new CraUnavailableError("x") instanceof TranscriptParseError);
  assert.ok(new TranscriptParseError("x") instanceof ParseError);
});
