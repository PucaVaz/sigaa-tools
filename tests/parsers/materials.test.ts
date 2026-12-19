import { test } from "node:test";

import {
  buildDownloadPostback, filenameFor, parseMaterials,
} from "../../packages/sigaa-client/src/parsers/materials.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";
import { NEW_LAYOUT_PAGE } from "./turma-html-edits.js";

const ID_TURMA = "369279";
const UFG_ID_TURMA = "1051061";
const MATERIALS = readFixture("materials.html");
const MIXED = readFixture("materials_mixed_items.html");
const UFG_TOPICS = readFixture("ufg/turma_topics.html");
const FIXTURES = [
  "materials.html", "materials_mixed_items.html", "materials_empty.html", "materials_changed_markup.html",
  "news_remote_class.html", "turma_topicos.html", "auth_redirect.html", "portal.html",
];
// Edits from tests/test_materials.py and tests/test_ufg_portal.py.
const UFG_UNKNOWN_EXTRA = UFG_TOPICS.replaceAll("'key':", "'outra':");
const EDITED: [string, string][] = [
  ["only non-material items", MIXED
    .replace(/<div class="item">\s*<span id="formAva:t:1:listaMateriais:0:material">[\s\S]*?<\/div>/, "")
    .replace(/<div class="item">\s*<a href="https:[\s\S]*?<\/div>/, "")],
  ["file item with a non-numeric id", MATERIALS.replace("'id':'1012158'", "'id':'not-a-number'")],
  ["ufg topics", UFG_TOPICS],
  ["ufg file with an unknown extra parameter", UFG_UNKNOWN_EXTRA],
  ["unrecognized markup", NEW_LAYOUT_PAGE],
];
const POSTBACKS: [string, string, string][] = [
  ["materials.html", MATERIALS, "1020982"],
  ["materials.html unknown id", MATERIALS, "999999"],
  ["ufg topics with key", UFG_TOPICS, "3588771"],
  ["ufg topics with an unknown extra", UFG_UNKNOWN_EXTRA, "3588771"],
];
const FILENAMES: [string, string | null, string | null][] = [
  ["Slides sobre introdução - I", "application/pdf", null],
  ["ignored", "application/pdf", 'attachment; filename="lista 1.pdf"'],
  ["a/b:c", "application/pdf", null],
  ["notas.PDF", "Application/PDF; charset=binary", null],
  ["", null, null],
  ["...", "text/plain", null],
  ["ignored", null, "attachment; filename*=UTF-8''lista%202.docx"],
  ["sem nome", "application/octet-stream", "inline"],
  ["planilha", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 'attachment; filename=" ..a?b.zip "'],
];

function materialsCase(name: string, html: string): ParityCase {
  const idTurma = name.startsWith("ufg") ? UFG_ID_TURMA : ID_TURMA;
  return {
    name: `parse_materials ${name}`,
    python: { call: "sigaa.parsers.materials:parse_materials", args: [html, idTurma] },
    typescript: () => parseMaterials(html, idTurma),
  };
}

test("materials parsers match the Python reference", t => {
  assertParity(t, [
    ...FIXTURES.map(name => materialsCase(name, readFixture(name))),
    ...EDITED.map(([name, html]) => materialsCase(name, html)),
    ...POSTBACKS.map(([name, html, materialId]): ParityCase => ({
      name: `build_download_postback ${name} ${materialId}`,
      python: { call: "sigaa.parsers.materials:build_download_postback", args: [html, materialId, "j_id3"] },
      typescript: () => buildDownloadPostback(html, materialId, "j_id3"),
    })),
    ...FILENAMES.map(([title, contentType, disposition]): ParityCase => ({
      name: `filename_for ${JSON.stringify([title, contentType, disposition])}`,
      python: { call: "sigaa.parsers.materials:filename_for", args: [title, contentType, disposition] },
      typescript: () => filenameFor(title, contentType, disposition),
    })),
  ]);
});
