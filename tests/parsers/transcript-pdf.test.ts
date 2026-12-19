import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";

import { extractLayoutText } from "../../packages/sigaa-client/src/pdf/text.js";
import { parseCraPdf } from "../../packages/sigaa-client/src/parsers/transcript.js";
import { assertParity, type ParityCase } from "../support/parser-parity.js";
import { outcomeOf, probePython } from "../support/python-probe.js";

// Synthetic, offline PDFs only: a real histórico carries personal data.

const HEADER = Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1");
const HELVETICA = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

type Body = string | Buffer;

const bytes = (body: Body) => (typeof body === "string" ? Buffer.from(body, "latin1") : body);

function streamObject(data: Body, { compress = false, extra = "" } = {}): Buffer {
  const raw = bytes(data);
  const payload = compress ? deflateSync(raw) : raw;
  const filter = compress ? " /Filter /FlateDecode" : "";
  return Buffer.concat([
    bytes(`<< /Length ${payload.length}${filter}${extra} >>\nstream\n`), payload, bytes("\nendstream"),
  ]);
}

/** Number objects from 1 and write a classic xref table, as tests/test_transcript_parser.py does. */
function assemble(objects: Body[], { trailer = "", header = HEADER } = {}): Buffer {
  const parts: Buffer[] = [header];
  let length = header.length;
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([bytes(`${index + 1} 0 obj\n`), bytes(body), bytes("\nendobj\n")]);
    parts.push(chunk);
    length += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n`, "0000000000 65535 f \n",
    ...offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailer} >>\nstartxref\n${length}\n%%EOF\n`];
  parts.push(bytes(xref.join("")));
  return Buffer.concat(parts);
}

function escape(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

/** Port of `_synthetic_text_pdf` from tests/test_transcript_parser.py, byte for byte. */
function syntheticTextPdf(lines: string[], { compress = false } = {}): Buffer {
  const operations = ["BT", "/F1 12 Tf", "72 720 Td"];
  lines.forEach((line, index) => {
    if (index) operations.push("0 -18 Td");
    operations.push(`(${escape(line)}) Tj`);
  });
  operations.push("ET");
  return assemble([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    HELVETICA,
    streamObject(operations.join("\n"), { compress }),
  ]);
}

interface PageSpec {
  content: Body | Body[];
  fonts?: string;
  compress?: boolean;
}

/** A document whose pages share fonts F1 (Helvetica) and any extra font objects. */
function document(
  pages: PageSpec[],
  { fontObjects = [HELVETICA], extraObjects = [] as Body[], trailer = "", inheritResources = false } = {},
): Buffer {
  const objects: Body[] = [];
  const fontBase = 3;
  const firstPage = fontBase + fontObjects.length;
  const fontRefs = fontObjects.map((_, index) => `/F${index + 1} ${fontBase + index} 0 R`).join(" ");
  const resources = `/Resources << /Font << ${fontRefs} >> >>`;
  const kids: string[] = [];
  const pageObjects: Body[] = [];
  const contentObjects: Body[] = [];
  let next = firstPage + pages.length;
  pages.forEach((page, index) => {
    kids.push(`${firstPage + index} 0 R`);
    const contents = Array.isArray(page.content) ? page.content : [page.content];
    const refs = contents.map(() => `${next++} 0 R`);
    contents.forEach(content => contentObjects.push(streamObject(content, { compress: page.compress })));
    const contentEntry = refs.length === 1 && !Array.isArray(page.content) ? refs[0] : `[${refs.join(" ")}]`;
    const pageResources = inheritResources ? "" : (page.fonts ?? resources);
    pageObjects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${pageResources} /Contents ${contentEntry} >>`);
  });
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages.length}${inheritResources ? ` ${resources}` : ""} >>`);
  objects.push(...fontObjects, ...pageObjects, ...contentObjects);
  // Extra objects follow the generated ones, so fonts can point at them by number.
  return assemble([...objects, ...extraObjects], { trailer });
}

function singlePage(content: Body, options: { compress?: boolean } = {}): Buffer {
  return document([{ content, compress: options.compress }]);
}

const textAt = (x: number, y: number, text: string, font = "/F1 10 Tf") => `BT ${font} ${x} ${y} Td (${escape(text)}) Tj ET`;

// A Type0 font with 2-byte Identity-H codes; only its ToUnicode CMap says which character each code is.
const GLYPHS = "CRA:0123456789., HISTOREMbtid";
const glyphCode = (char: string) => GLYPHS.indexOf(char) + 1;
const hexText = (text: string) => Array.from(text, char => glyphCode(char).toString(16).padStart(4, "0")).join("");
const toUnicodeCMap = [
  "/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
  "/CMapName /Test-UCS def", "1 begincodespacerange <0000> <FFFF> endcodespacerange",
  `${GLYPHS.length - 4} beginbfchar`,
  ...Array.from(GLYPHS.slice(0, -4), char => `<${hexText(char)}> <${char.charCodeAt(0).toString(16).padStart(4, "0")}>`),
  "endbfchar",
  // The last four glyphs as one range: consecutive codes, consecutive characters are not required here.
  `1 beginbfrange <${hexText("b")}> <${hexText("d")}> [<0062> <0074> <0069> <0064>] endbfrange`,
  "endcmap", "CMapName currentdict /CMap defineresource pop", "end end",
].join("\n");

function type0Document(content: string, { compress = false } = {}): Buffer {
  const objects: Body[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 7 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Arial /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 8 0 R >>",
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Arial /DW 1000 /W [1 [667 722 667] 4 [278] 5 14 556 15 [278 278 278] 18 ${GLYPHS.length} 600] >>`,
    streamObject(content, { compress }),
    HELVETICA,
    streamObject(toUnicodeCMap, { compress }),
  ];
  return assemble(objects);
}

// A simple TrueType font with /Widths, /Differences and a 1-byte ToUnicode bfrange.
function simpleFontDocument(content: string): Buffer {
  const widths = Array.from({ length: 95 }, (_, index) => 500 + (index % 7) * 20).join(" ");
  const cmap = [
    "begincmap", "1 begincodespacerange <00> <FF> endcodespacerange",
    "1 beginbfrange <41> <43> <0041> endbfrange", "endcmap",
  ].join("\n");
  const objects: Body[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    `<< /Type /Font /Subtype /TrueType /BaseFont /Verdana /FirstChar 32 /LastChar 126 /Widths [${widths}] /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /C /R /A 128 /Euro /ccedilla] >> /ToUnicode 7 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /MacRomanEncoding >>",
    streamObject(content),
    streamObject(cmap),
  ];
  return assemble(objects);
}

/** PDF 1.5 layout: objects packed in an object stream, located by a predictor-encoded xref stream. */
function objectStreamDocument(content: string): Buffer {
  const packed = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>",
    HELVETICA,
  ];
  let index = "";
  let body = "";
  packed.forEach((object, position) => {
    index += `${position + 1} ${body.length} `;
    body += `${object}\n`;
  });
  const objectStream = streamObject(index + body, { compress: true, extra: ` /Type /ObjStm /N ${packed.length} /First ${index.length}` });
  const header = Buffer.from("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n", "latin1");
  const parts: Buffer[] = [header];
  let length = header.length;
  const append = (number: number, body: Buffer) => {
    const chunk = Buffer.concat([bytes(`${number} 0 obj\n`), body, bytes("\nendobj\n")]);
    const offset = length;
    parts.push(chunk);
    length += chunk.length;
    return offset;
  };
  const objectStreamOffset = append(5, objectStream);
  const contentOffset = append(6, streamObject(content, { compress: true }));
  const xrefOffset = length;
  // Rows of [type, offset (2 bytes), index]; PNG "Up" predictor rows, as iText writes them.
  const rows = [[0, 0, 255], [2, 5, 0], [2, 5, 1], [2, 5, 2], [2, 5, 3], [1, objectStreamOffset, 0], [1, contentOffset, 0], [1, xrefOffset, 0]]
    .map(([type, field, generation]) => [type, field >> 8, field & 0xff, generation]);
  const predicted: number[] = [];
  rows.forEach((row, rowIndex) => {
    predicted.push(2, ...row.map((value, column) => (value - (rowIndex ? rows[rowIndex - 1][column] : 0) + 256) % 256));
  });
  const xref = streamObject(Buffer.from(predicted), {
    compress: true,
    extra: " /Type /XRef /Size 8 /W [1 2 1] /Root 1 0 R /DecodeParms << /Columns 4 /Predictor 12 >>",
  });
  append(7, xref);
  parts.push(bytes(`startxref\n${xrefOffset}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** Python's `base64.a85encode`, without the Adobe framing. */
function ascii85(text: string): string {
  const data = Buffer.from(text, "latin1");
  let out = "";
  for (let index = 0; index < data.length; index += 4) {
    const chunk = Buffer.alloc(4);
    data.copy(chunk, 0, index, index + 4);
    let value = chunk.readUInt32BE(0);
    const digits: string[] = [];
    for (let count = 0; count < 5; count++) {
      digits.unshift(String.fromCharCode(33 + (value % 85)));
      value = Math.floor(value / 85);
    }
    out += digits.slice(0, Math.min(4, data.length - index) + 1).join("");
  }
  return out;
}

/**
 * A layout in the shape of a SIGAA histórico: each field its own text object
 * (JasperReports style), component rows, and the indices box at the end.
 * Class-level data only; the student fields are placeholders.
 */
function transcriptLikePage(): Buffer {
  const field = (x: number, y: number, text: string, font = "/F1 7 Tf") =>
    `BT ${font} 1 0 0 1 ${x} ${y} Tm (${escape(text)}) Tj ET`;
  const rows = [
    ["2023.1", "DSCO00022", "INTRODUCAO A COMPUTACAO", "60", "8.5", "APR"],
    ["2023.1", "GDSCO0051", "CALCULO DIFERENCIAL E INTEGRAL I", "90", "7.0", "APR"],
    ["2023.2", "DSCO00023", "ESTRUTURAS DE DADOS", "60", "9.2", "APR"],
  ];
  const lines = [
    "0.8 w 30 40 535 760 re S",
    field(200, 800, "UNIVERSIDADE FEDERAL DA PARAIBA", "/F2 10 Tf"),
    field(230, 786, "HISTORICO ESCOLAR", "/F2 9 Tf"),
    field(40, 760, "Nome:"), field(80, 760, "ALUNO DE EXEMPLO"),
    field(40, 748, "Curso:"), field(80, 748, "CIENCIA DA COMPUTACAO"),
    field(40, 720, "Ano/Periodo"), field(100, 720, "Componente"), field(180, 720, "Nome"),
    field(400, 720, "CH"), field(440, 720, "Media"), field(490, 720, "Situacao"),
    ...rows.flatMap((row, index) => {
      const y = 706 - index * 12;
      return [field(40, y, row[0]), field(100, y, row[1]), field(180, y, row[2]), field(400, y, row[3]), field(445, y, row[4]), field(490, y, row[5])];
    }),
    "0.5 w 40 560 120 40 re S 170 560 120 40 re S",
    field(44, 590, "Periodo Letivo Atual:"), field(140, 590, "9"),
    field(44, 578, "CRA:", "/F2 8 Tf"), field(174, 578, "MC:", "/F2 8 Tf"),
    field(80, 566, "8.0152", "/F1 9 Tf"), field(210, 566, "7.9001", "/F1 9 Tf"),
  ];
  return document([{ content: lines.join("\n"), compress: true }], {
    fontObjects: [HELVETICA, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"],
  });
}

/** The base document plus an appended revision whose xref section points back with /Prev. */
function incrementalUpdate({ freeEntry = true } = {}): Buffer {
  const base = BASE.toString("latin1");
  const previousXref = Number(/startxref\n(\d+)/.exec(base)![1]);
  const content = streamObject(textAt(72, 650, "Atualizado: CRA 6.66"));
  const page = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>`;
  const parts: Buffer[] = [Buffer.from(base, "latin1")];
  let length = parts[0].length;
  const add = (number: number, body: Body) => {
    const chunk = Buffer.concat([bytes(`${number} 0 obj\n`), bytes(body), bytes("\nendobj\n")]);
    const offset = length;
    parts.push(chunk);
    length += chunk.length;
    return offset;
  };
  const pageOffset = add(3, page);
  const contentOffset = add(6, content);
  // Without a leading `0 1` subsection pypdf takes the table for a misnumbered one and renumbers it.
  const xref = `xref\n${freeEntry ? "0 1\n0000000000 65535 f\r\n" : ""}3 1\n${String(pageOffset).padStart(10, "0")} 00000 n\r\n6 1\n${String(contentOffset).padStart(10, "0")} 00000 n\r\n`
    + `trailer\n<< /Size 7 /Root 1 0 R /Prev ${previousXref} >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(bytes(xref));
  return Buffer.concat(parts);
}

const ENCRYPT = " /Encrypt << /Filter /Standard /V 1 /R 2 /O <" + "28bf4e5e4e758a41".repeat(4)
  + "> /U <" + "64003e56fffa0108".repeat(4) + "> /P -44 >> /ID [<0123456789abcdef0123456789abcdef> <0123456789abcdef0123456789abcdef>]";

/** Deterministic noise, so a garbage-input case is the same on every run. */
function noise(length: number, seed = 0x2545f491): Buffer {
  const out = Buffer.alloc(length);
  let state = seed;
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

const BASE = syntheticTextPdf(["HISTORICO ACADEMICO", "CRA: 8.73"]);

const PDFS: Record<string, Buffer> = {
  "the Python test's synthetic PDF": BASE,
  "synthetic PDF, Flate-compressed": syntheticTextPdf(["HISTORICO ACADEMICO", "CRA: 8.73"], { compress: true }),
  "several lines": syntheticTextPdf([
    "UNIVERSIDADE FEDERAL DA PARAIBA", "HISTORICO ESCOLAR", "Periodo letivo: 2024.1", "CRA: 7,25", "MC: 6.80",
  ]),
  "label and value as separate text objects": singlePage(
    [textAt(72, 700, "Indices academicos"), textAt(300, 680, "8.91"), textAt(72, 680, "CRA:")].join("\n"),
  ),
  "boxed value too far right of the label": singlePage([
    "0.5 w 60 640 m 400 640 l S 250 650 60 20 re S",
    textAt(110, 710, "9"), textAt(72, 690, "CRA:", "/F1 9 Tf"), textAt(260, 670, "6.54", "/F1 11 Tf"),
  ].join("\n"), { compress: true }),
  "boxed value below the label, period number above": singlePage([
    "0.5 w 60 640 m 400 640 l S 140 650 60 20 re S",
    textAt(110, 710, "9"), textAt(72, 690, "CRA:", "/F1 9 Tf"), textAt(150, 670, "6.54", "/F1 11 Tf"),
  ].join("\n"), { compress: true }),
  "a transcript-like page": transcriptLikePage(),
  "baselines a little apart merge into one line": singlePage([
    textAt(72, 700, "CRA"), textAt(110, 698.5, "8,88", "/F1 9 Tf"), textAt(300, 701, "Pagina 1/1", "/F1 7 Tf"),
  ].join("\n")),
  "y axis flipped, as Word's publish writes it": singlePage(
    "1 0 0 -1 0 792 cm BT /F1 10 Tf 1 0 0 -1 72 100 Tm (HISTORICO) Tj 1 0 0 -1 72 120 Tm (CRA: 7.40) Tj ET",
  ),
  "text drawn right to left within one BT": singlePage(
    "BT /F1 10 Tf 1 0 0 1 300 700 Tm (9.10) Tj 1 0 0 1 72 700 Tm (CRA) Tj 1 0 0 1 72 680 Tm (Fim) Tj ET",
  ),
  "a font missing from the resources": singlePage([
    textAt(72, 700, "CRA: 1.11", "/F9 10 Tf"), textAt(72, 680, "CRA: 6.20"),
  ].join("\n")),
  "text shown before any Tf": singlePage("BT 72 700 Td (CRA: 6.20) Tj ET"),
  "page without /Contents": assemble([
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ]),
  "inline image, comments and marked content": singlePage([
    "% a comment line", "/P << /MCID 0 >> BDC", textAt(72, 720, "CRA:"), "EMC",
    "q 10 0 0 10 200 700 cm BI /W 2 /H 2 /BPC 8 /CS /G ID \x01\x02EI\x03\x04 EI Q",
    textAt(72, 705, "7,07"),
  ].join("\n")),
  "ASCIIHex and ASCII85 filter chains": assemble([
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents [5 0 R 6 0 R] >>",
    HELVETICA,
    streamObject(Buffer.from(deflateSync(textAt(72, 720, "CRA")).toString("hex") + ">"), { extra: " /Filter [/ASCIIHexDecode /FlateDecode]" }),
    streamObject(`${ascii85(textAt(72, 706, "5.05"))}~>`, { extra: " /Filter /ASCII85Decode" }),
  ]),
  "an incremental update with /Prev": incrementalUpdate(),
  "an incremental update whose xref skips object 0": incrementalUpdate({ freeEntry: false }),
  "accented WinAnsi text": document([{
    content: [textAt(72, 720, "\xcdndices acad\xeamicos", "/F2 10 Tf"), textAt(72, 706, "C.R.A.: 8,30", "/F2 10 Tf")].join("\n"),
  }], { fontObjects: [HELVETICA, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"] }),
  "a Type 1 font program's own encoding": document([{ content: textAt(72, 720, "ABC: 7.20", "/F2 10 Tf") }], {
    fontObjects: [HELVETICA, "<< /Type /Font /Subtype /Type1 /BaseFont /Custom /FontDescriptor 7 0 R >>"],
    extraObjects: [
      "<< /Type /FontDescriptor /FontName /Custom /Flags 4 /MissingWidth 610 /FontFile 8 0 R >>",
      streamObject("%!PS-AdobeFont-1.0: Custom\n/Encoding 256 array\ndup 65 /C put\ndup 66 /R put\ndup 67 /A put\nreadonly def\ncurrentfile eexec\n\x80\x81"),
    ],
  }),
  "a zero-width space and horizontal scaling": document([{
    content: [
      "BT /F2 10 Tf 72 720 Td [(CRA) -900 (:) -1500 (6.43)] TJ ET",
      "BT /F1 10 Tf 0 Tz 72 700 Td (scaled away) Tj ET",
    ].join("\n"),
  }], { fontObjects: [HELVETICA, `<< /Type /Font /Subtype /TrueType /BaseFont /Narrow /FirstChar 32 /LastChar 126 /Widths [0 ${Array(94).fill(480).join(" ")}] >>`] }),
  "a Tf with a stray operand": singlePage("BT / /F1 10 Tf 72 720 Td (CRA: 6.66) Tj ET"),
  "a malformed Tc operand that no show uses": singlePage("BT /F1 10 Tf (x) Tc 72 720 Td ET\n" + textAt(72, 700, "CRA: 6.67")),
  "a font descriptor pointing at a missing font file": document([{ content: textAt(72, 720, "CRA: 7.21", "/F2 10 Tf") }], {
    fontObjects: [HELVETICA, "<< /Type /Font /Subtype /Type1 /BaseFont /Custom /FontDescriptor 7 0 R >>"],
    extraObjects: ["<< /Type /FontDescriptor /FontName /Custom /Flags 4 /FontFile 99 0 R >>"],
  }),
  "a zero horizontal scale between two shows": singlePage("BT /F1 10 Tf 0 Tz 72 700 Td (CRA) Tj 40 0 Td (6.43) Tj ET"),
  "Type 3 fonts with and without standard glyph names": document([{
    content: [textAt(72, 720, "CRA: 5.43", "/F2 10 Tf"), textAt(72, 700, "CRA: 9.99", "/F3 10 Tf")].join("\n"),
  }], {
    fontObjects: [
      HELVETICA,
      "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /C 7 0 R /R 7 0 R /A 7 0 R >> /Encoding << /Differences [32 /space] >> /FirstChar 32 /LastChar 32 /Widths [250] >>",
      "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /g1 7 0 R >> /Encoding << /Differences [65 /g1] >> >>",
    ],
  }),
  "CRA and MC table cells": singlePage([
    textAt(72, 700, "CRA"), textAt(140, 700, "MC"), textAt(72, 686, "8.61"), textAt(140, 686, "7.20"),
  ].join("\n")),
  "empty CRA cell beside an MC value": singlePage([
    textAt(72, 700, "CRA"), textAt(140, 700, "MC"), textAt(140, 686, "7.20"),
  ].join("\n")),
  "TJ kerning, leading and quote operators": singlePage([
    "BT /F1 11 Tf 14 TL 72 720 Td [(HIST) -40 (ORICO) 250 (ACAD) 120 (EMICO)] TJ",
    "T* (Curso: Ciencia da Computacao) Tj (Periodo 2025.2) ' 2 0.5 (Coeficiente \\(CRA\\): 9,02) \" ET",
  ].join("\n")),
  "text matrix and scaled graphics state": singlePage([
    "q 1.5 0 0 1.5 20 -300 cm BT /F1 8 Tf 1 0 0 1 40 600 Tm (CRA =) Tj 1 0 0 1 80 600 Tm (5.5) Tj ET Q",
    "BT /F1 10 Tf 2 Tc 3 Tw 90 Tz 1 Ts 72 300 Td (Resumo final) Tj ET",
  ].join("\n")),
  "rotated text is left out": singlePage([
    "BT /F1 10 Tf 0 1 -1 0 500 100 Tm (CRA: 1.00) Tj ET", textAt(72, 700, "CRA: 6.66"),
  ].join("\n")),
  "contents split across an array of streams": document([{ content: ["BT /F1 12 Tf 72 720 Td (CRA:", ") Tj ET\n" + textAt(150, 720, "4,44")] }]),
  "resources inherited from the page tree": document([{ content: textAt(72, 720, "CRA: 3.30") }], { inheritResources: true }),
  "standard fonts without /Widths": document([{
    content: [textAt(72, 720, "Historico", "/F2 12 Tf"), textAt(72, 700, "Courier text", "/F3 10 Tf"), textAt(250, 700, "CRA 7.77", "/F1 10 Tf")].join("\n"),
  }], { fontObjects: [HELVETICA, "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"] }),
  "Type0 Identity-H font with a ToUnicode CMap": type0Document([
    `BT /F1 10 Tf 72 720 Td <${hexText("HISTORICO")}> Tj ET`,
    `BT /F1 10 Tf 72 700 Td [<${hexText("CRA:")}> -300 <${hexText("8.15")}>] TJ ET`,
    `BT /F1 10 Tf 72 680 Td <${hexText("bdtiM 1")}> Tj ET`,
  ].join("\n")),
  "Type0 font, Flate-compressed": type0Document(`BT /F1 12 Tf 100 500 Td <${hexText("CRA")}> Tj 0 -14 Td <${hexText("9.99")}> Tj ET`, { compress: true }),
  "TrueType /Widths, /Differences and a 1-byte ToUnicode": simpleFontDocument([
    "BT /F1 10 Tf 72 720 Td (ABC: 7.10) Tj ET", "BT /F2 10 Tf 72 700 Td (Hist\\363rico \\200 \\215) Tj ET",
    "BT /F1 10 Tf 72 680 Td (\\200\\201 xyz) Tj ET",
  ].join("\n")),
  "two pages": document([
    { content: textAt(72, 720, "HISTORICO ACADEMICO - pagina 1") },
    { content: [textAt(72, 720, "Indices"), textAt(72, 700, "CRA: 6,10")].join("\n"), compress: true },
  ]),
  "object stream and xref stream": objectStreamDocument(textAt(72, 720, "CRA: 8.02")),
  "wrong xref offsets": Buffer.from(BASE.toString("latin1").replace(/^(\d{10}) 00000 n/m, "0000000003 00000 n"), "latin1"),
  "startxref pointing nowhere": Buffer.from(BASE.toString("latin1").replace(/startxref\n\d+/, "startxref\n77"), "latin1"),
  "no CRA in the text": syntheticTextPdf(["HISTORICO ACADEMICO", "Average result: 8.75"]),
  "conflicting CRA values": syntheticTextPdf(["CRA: 8.50", "Resumo", "CRA: 8.75"]),
  "CRA out of range": syntheticTextPdf(["CRA: 10,01"]),
  "page with graphics only": singlePage("0 0 m 100 100 l S"),
  "no pages": assemble(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>"]),
  "encrypted trailer": document([{ content: textAt(72, 720, "CRA: 8.73") }], { trailer: ENCRYPT }),
  "encrypted trailer with an unsupported handler": document([{ content: textAt(72, 720, "CRA: 8.73") }], { trailer: " /Encrypt << /Filter /Custom >>" }),
  "truncated in the middle": BASE.subarray(0, Math.floor(BASE.length / 2)),
  "truncated before %%EOF": BASE.subarray(0, BASE.length - 6),
  "EOF marker cut short": BASE.subarray(0, BASE.length - 2),
  "malformed after the header": Buffer.from("%PDF-1.7\nPRIVATE-MALFORMED-CONTENT"),
  "header and random bytes": Buffer.concat([Buffer.from("%PDF-1.4\n"), noise(256)]),
  "header and random bytes ending in %%EOF": Buffer.concat([Buffer.from("%PDF-1.4\n"), noise(256), Buffer.from("\nstartxref\n12\n%%EOF\n")]),
  "header only": Buffer.from("%PDF-"),
  "empty bytes": Buffer.alloc(0),
  "not a PDF": Buffer.from("PRIVATE-PDF-CONTENT"),
  "PNG bytes": Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
};

test("parse_cra_pdf matches the Python reference", t => {
  const cases: ParityCase[] = Object.entries(PDFS).map(([name, content]) => ({
    name: `parse_cra_pdf ${name}`,
    python: { call: "tests.support.transcript_probe:parse_cra_pdf", args: [content.toString("base64")] },
    typescript: () => parseCraPdf(content),
  }));
  cases.push({
    name: "parse_cra_pdf rejects text instead of bytes",
    python: { call: "sigaa.parsers.transcript:parse_cra_pdf", args: ["%PDF-1.4"] },
    typescript: () => parseCraPdf("%PDF-1.4" as unknown as Uint8Array),
  });
  assertParity(t, cases);
});

test("the synthetic PDF generator matches the Python test's", t => {
  const lines = ["HISTORICO ACADEMICO", "CRA: 8.73"];
  const reference = probePython([{ call: "tests.test_transcript_parser:_synthetic_text_pdf", args: [lines] }]);
  if (reference === null) {
    t.skip("SIGAA_REFERENCE_PYTHON is not configured");
    return;
  }
  assert.deepStrictEqual(reference[0], { ok: { $bytes: syntheticTextPdf(lines).toString("base64") } });
});

test("PDF errors never echo private document content", () => {
  for (const content of [Buffer.from("PRIVATE-PDF-CONTENT"), Buffer.from("%PDF-1.7\nPRIVATE-MALFORMED-CONTENT")]) {
    assert.throws(() => parseCraPdf(content), (error: Error) =>
      !error.message.includes("PRIVATE") && error.name === "TranscriptParseError");
  }
  assert.equal(parseCraPdf(new Uint8Array(BASE)), "8.73");
});

// Inputs pypdf cannot read at all: there is no layout text to compare.
const UNREADABLE = new Set([
  "text shown before any Tf", "page without /Contents", "a zero horizontal scale between two shows",
  "a Tf with a stray operand", "a malformed Tc operand that no show uses", "a font descriptor pointing at a missing font file",
  "encrypted trailer", "encrypted trailer with an unsupported handler", "truncated in the middle", "truncated before %%EOF",
  "malformed after the header", "header and random bytes", "header and random bytes ending in %%EOF", "header only",
  "empty bytes", "not a PDF", "PNG bytes",
]);

test("layout text matches pypdf's layout mode", t => {
  const readable = Object.entries(PDFS).filter(([name]) => !UNREADABLE.has(name));
  const reference = probePython(readable.map(([, content]) => (
    { call: "tests.support.transcript_probe:layout_text", args: [content.toString("base64")] })));
  if (reference === null) {
    t.skip("SIGAA_REFERENCE_PYTHON is not configured");
    return;
  }
  const mismatches = readable.flatMap(([name, content], index) => {
    const ours = outcomeOf(() => extractLayoutText(content));
    try {
      assert.deepStrictEqual(ours, reference[index]);
      return [];
    } catch (error) {
      return [`${name}: ${(error as Error).message}`];
    }
  });
  assert.deepStrictEqual(mismatches, [], `${mismatches.length}/${readable.length} layouts differ from pypdf`);
});
