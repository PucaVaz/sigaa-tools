import assert from "node:assert/strict";
import { test } from "node:test";

import { ParseError } from "../../packages/core/src/domain/errors.js";
import { CraUnavailableError, parseCraText, TranscriptParseError } from "../../packages/sigaa-client/src/parsers/transcript.js";
import { assertParity, type ParityCase } from "../support/parser-parity.js";

const pad = (count: number) => " ".repeat(count);

// From tests/test_transcript_parser.py, plus layout and number-format edges.
const TEXTS = [
  "Coeficiente de Rendimento Acadêmico (CRA): 8,76",
  "CRA = 7.50",
  "Índices acadêmicos\nCRA\n8,42\nFim",
  "Índices acadêmicos\nCRA\nObservação\nValor: 9,10",
  "8.25\nCRA",
  "cra: 0,00",
  "CRA: 10.00",
  "CRA      MC\n8.61     7.20",
  "Resumo\nCRA: 8,40\nDetalhamento\nCRA\n8.40",
  `${pad(7)}9\nCRA:\n${pad(27)}6.54`,
  `${pad(7)}9\nCRA:\n`,
  "CRA      MC\n         7.20",
  "MC      CRA\n7.20",
  "Average result: 8.75",
  "CRA without value",
  "CRA: 10,01",
  "CRA: 8,50\nResumo\nCRA: 8,75",
  "CRA sem valor - estudante PRIVATE-STUDENT-ID",
  "",
  "C.R.A.: 7,1", "C R A 6.5", "CRAS 7.0", "XCRA 7.0", "CRA: +8.5", "CRA: -0.00", "CRA: 007.50",
  "CRA: 8.4\nCRA 8.40", "CRA: 8.40\nCRA 8.4", "CRA: 1234", "CRA: 8.5.1", "CRA = abc\n8,0",
  "CRA\r\n7,77", "CRA\r7,77", "ＣＲＡ： ８，５", "CRA: ٨٫٥", "CRA: ٨.٥",
  "Período 9\nCRA\nnada\nnada\nnada\n8,0", "8,0\nnada\nnada\nnada\nCRA", "8,0\nnada\nnada\nCRA",
  "MC  CRA  IRA\n 1.0 7.5 9.9", "CRA\n99 8.5", "CRA\n" + pad(41) + "8.5", "CRA\n" + pad(40) + "8.5",
  "é CRA\n  8.1", "😀😀  CRA   MC\n😀😀  7.25  6.0",
];

test("parse_cra_text matches the Python reference", t => {
  const cases: ParityCase[] = TEXTS.map(text => ({
    name: `parse_cra_text ${JSON.stringify(text)}`,
    python: { call: "sigaa.parsers.transcript:parse_cra_text", args: [text] },
    typescript: () => parseCraText(text),
  }));
  assertParity(t, cases);
});

test("transcript errors keep the reference hierarchy", () => {
  assert.ok(new CraUnavailableError("x") instanceof TranscriptParseError);
  assert.ok(new TranscriptParseError("x") instanceof ParseError);
});
