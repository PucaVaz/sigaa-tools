import { test } from "node:test";

import { htmlUnescape } from "../../packages/sigaa-client/src/html/unescape.js";
import { assertParity, type ParityCase } from "../support/parser-parity.js";

const NUMERIC_SAMPLES = [
  0, 1, 9, 11, 13, 14, 31, 65, 127, 128, 129, 150, 159, 160, 225, 0xd800, 0xdfff, 0xfdd0, 0xfdef,
  0xfffd, 0xfffe, 0xffff, 0x1f600, 0x1fffe, 0x10ffff, 0x110000, 99999999999,
];
const INPUTS = [
  "no references at all",
  "Cl&aacute;udia", "Cl&#225;udia", "Cl&#xE1;udia", "Cl&#XE1udia", "Declara&#231;&#227;o de V&#237;nculo",
  "&amp; &amp &ampx &amp;x &AMP; &lt;p&gt;", "&notit; &notin; &not &noti", "&unknown; &; & &# &#x; &#;",
  "&nbsp;&copy&copy;&hellip;", "&%foo &amp%", "&amp\rx &aacute\0y &CounterClockwiseContourIntegral;",
  "&bogusbogusbogusbogusbogusbogusbogusbogus;", "&lt;&lt&ltx&lt;x",
  ...NUMERIC_SAMPLES.flatMap(code => [`a&#${code};b`, `a&#x${code.toString(16)}b`]),
];

test("htmlUnescape matches Python's html.unescape", t => {
  const cases: ParityCase[] = INPUTS.map(input => ({
    name: JSON.stringify(input),
    python: { call: "html:unescape", args: [input] },
    typescript: () => htmlUnescape(input),
  }));
  assertParity(t, cases);
});
