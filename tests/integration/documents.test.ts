/**
 * Academic document validation and private file writing. Mirrors
 * tests/test_academic_documents.py and the file parts of test_mcp_downloads.py.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync as realpath, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AcademicDocumentError,
  ATESTADO_MATRICULA,
  DECLARACAO_VINCULO,
  documentSpec,
  HISTORICO,
  parseContentType,
  sanitizeDownloadFilename,
  validateAcademicDocument,
  writeAcademicDocument,
  writePrivateFile,
} from "../../packages/sigaa-client/src/documents.js";
import { PROFILE } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { FileExistsError } from "../../packages/sigaa-client/src/python.js";
import { parseHtml } from "../../packages/sigaa-client/src/html/soup.js";
import { assertParity, type ParityCase, readFixture } from "../support/parser-parity.js";

const ATESTADO = readFixture("atestado_matricula.html");
const PRIVATE_MODE = 0o600;
const PERMISSION_BITS = 0o777;

function inTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "sigaa-documents-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bytesView(document: { content: Buffer }): unknown {
  return { ...document, content: { $bytes: document.content.toString("base64") } };
}

test("document validation, file names and content types match the Python reference", t => {
  const responses: Array<[string, Buffer, string | null]> = [
    [HISTORICO, Buffer.from("%PDF-1.7\nsynthetic fixture"), "application/pdf"],
    [DECLARACAO_VINCULO, Buffer.from("%PDF-1.7\nsynthetic fixture"), "Application/PDF; name=x.pdf"],
    [HISTORICO, Buffer.from("<html>login</html>"), "text/html;charset=ISO-8859-1"],
    [HISTORICO, Buffer.from("not a PDF"), "application/pdf"],
    [HISTORICO, Buffer.from("%PDF-1.7"), "text/html"],
    [HISTORICO, Buffer.from("%PDF-1.7"), null],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO, "latin1"), "text/html;charset=ISO-8859-1"],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO, "latin1"), "text/html"],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO, "utf8"), 'text/html; charset="UTF-8"'],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO, "latin1"), "text/html; charset=utf-8"],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO, "latin1"), "text/html; charset=x-unknown"],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO.replace("<head>", "<HEAD lang=pt>"), "latin1"), "text/html;charset=ISO-8859-1"],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO.replace("<head>", "<head><base href=\"/x/\">"), "latin1"), "text/html;charset=ISO-8859-1"],
    [ATESTADO_MATRICULA, Buffer.from(ATESTADO.replace(/<\/?head>/g, ""), "latin1"), "text/html;charset=ISO-8859-1"],
    [ATESTADO_MATRICULA, Buffer.from("<html><h3>Portal</h3></html>"), "text/html;charset=ISO-8859-1"],
    [ATESTADO_MATRICULA, Buffer.alloc(0), "text/html"],
    [ATESTADO_MATRICULA, Buffer.from("%PDF-1.7"), "application/pdf"],
    ["boletim", Buffer.from("%PDF-1.7"), "application/pdf"],
  ];
  const names = [
    "slides.pdf", "../../evil.bin", "..\\..\\evil.bin", "  aula 01.pdf  ", "a:b*c?d\"e<f>g|h.pdf", "...", "", " . ",
    "con.txt", "LPT1", "com9.tar.gz", "COM10.txt", "nul", "Relatório.pdf", "Relatório.pdf", "x\u0000y\u001f.pdf",
    `${"a".repeat(300)}.pdf`, "b".repeat(300), `${"c".repeat(230)}.${"d".repeat(30)}`, `${"é".repeat(250)}.pdf`,
    "/etc/passwd", "dir/", ".hidden", "trailing.", " nbsp ",
  ];
  const contentTypes = [
    "text/html;charset=ISO-8859-1", "TEXT/HTML; CHARSET=UTF-8", 'text/html; charset="utf-8"', "text/html; charset=",
    "text/html; charset", "texthtml", "a/b/c", "", "application/pdf;name=\"a;b\";charset=latin1", "text/html; charset=é",
    "charset=utf-8", " text/html ; charset = utf-8 ", 'text/html; charset="\\"x\\""', "text/html; charset=<utf-8>",
  ];
  const cases: ParityCase[] = [
    ...responses.map(([kind, content, contentType], index) => ({
      name: `validate_academic_document #${index} ${kind} ${contentType}`,
      python: { call: "tests.support.documents_probe:validate", args: [kind, content.toString("base64"), contentType] },
      typescript: () => bytesView(validateAcademicDocument(kind, content, contentType, { profile: PROFILE })),
    })),
    ...[HISTORICO, DECLARACAO_VINCULO, ATESTADO_MATRICULA, "boletim", "it's"].map(kind => ({
      name: `document_spec ${kind}`,
      python: { call: "sigaa.documents:document_spec", args: [kind] },
      typescript: () => documentSpec(kind),
    })),
    ...names.map(name => ({
      name: `sanitize_download_filename ${JSON.stringify(name)}`,
      python: { call: "sigaa.documents:sanitize_download_filename", args: [name] },
      typescript: () => sanitizeDownloadFilename(name),
    })),
    ...contentTypes.map(value => ({
      name: `_parse_content_type ${JSON.stringify(value)}`,
      python: { call: "sigaa.documents:_parse_content_type", args: [value] },
      typescript: () => parseContentType(value),
    })),
  ];
  assertParity(t, cases);
});

test("PDF documents are validated and HTTP 200 error pages refused", () => {
  for (const kind of [HISTORICO, DECLARACAO_VINCULO]) {
    const content = Buffer.from("%PDF-1.7\nsynthetic fixture");
    const document = validateAcademicDocument(kind, content, "application/pdf", { profile: PROFILE });
    assert.deepEqual(document.content, content);
    assert.equal(document.media_type, "application/pdf");
  }
  for (const [content, contentType] of [
    ["<html>login</html>", "text/html;charset=ISO-8859-1"], ["not a PDF", "application/pdf"], ["%PDF-1.7", "text/html"],
  ]) {
    assert.throws(() => validateAcademicDocument(HISTORICO, Buffer.from(content), contentType, { profile: PROFILE }),
      (error: unknown) => error instanceof AcademicDocumentError && /valid PDF/.test(error.message));
  }
});

test("the enrollment certificate keeps its encoding and gains an asset base", () => {
  const content = Buffer.from(ATESTADO, "latin1");
  const document = validateAcademicDocument(ATESTADO_MATRICULA, content, "text/html;charset=ISO-8859-1", { profile: PROFILE });
  assert.notDeepEqual(document.content, content);
  assert.ok(document.content.includes('<base href="https://sigaa.ufpb.br/">'));
  assert.equal(document.media_type, "text/html");
  assert.equal(document.charset, "iso-8859-1");
  const saved = parseHtml(document.content.toString("latin1"));
  const base = saved.find("base")?.attr("href") as string;
  assert.equal(new URL(saved.find("link")?.attr("href") as string, base).toString(),
    "https://sigaa.ufpb.br/sigaa/css/atestado_matricula.css");
  assert.throws(() => validateAcademicDocument(ATESTADO_MATRICULA, Buffer.from("<html><h3>Portal</h3></html>"),
    "text/html;charset=ISO-8859-1", { profile: PROFILE }),
  (error: unknown) => error instanceof AcademicDocumentError && /unexpected/.test(error.message));
});

test("writing a document refuses to overwrite unless explicit", () => {
  inTempDir(dir => {
    const first = validateAcademicDocument(HISTORICO, Buffer.from("%PDF-1.7\nfirst"), "application/pdf", { profile: PROFILE });
    const second = validateAcademicDocument(HISTORICO, Buffer.from("%PDF-1.7\nsecond"), "application/pdf", { profile: PROFILE });
    const target = join(dir, "historico.pdf");
    // The reference returns the resolved path (macOS tmpdir is behind a symlink).
    assert.equal(writeAcademicDocument(first, target), join(realpath(dir), "historico.pdf"));
    assert.equal(statSync(target).mode & PERMISSION_BITS, PRIVATE_MODE);
    assert.throws(() => writeAcademicDocument(second, target), (error: unknown) =>
      error instanceof FileExistsError && error.message === `[Errno 17] File exists: '${target}'`);
    assert.deepEqual(readFileSync(target), first.content);
    writeAcademicDocument(second, target, { overwrite: true });
    assert.deepEqual(readFileSync(target), second.content);
    assert.equal(statSync(target).mode & PERMISSION_BITS, PRIVATE_MODE);
    // The atomic replace leaves no temporary file behind.
    assert.deepEqual(readdirSync(dir), ["historico.pdf"]);
  });
});

test("a private file is never written through an existing path or symlink", () => {
  inTempDir(dir => {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep me");
    const link = join(dir, "link.pdf");
    symlinkSync(victim, link);
    assert.throws(() => writePrivateFile(link, Buffer.from("x")), FileExistsError);
    assert.equal(readFileSync(victim, "utf8"), "keep me");
    const dangling = join(dir, "dangling.pdf");
    symlinkSync(join(dir, "missing.txt"), dangling);
    assert.throws(() => writePrivateFile(dangling, Buffer.from("x")), FileExistsError);
    assert.ok(!existsSync(join(dir, "missing.txt")));
  });
});

test("a hostile server filename stays one contained component", () => {
  inTempDir(dir => {
    for (const hostile of ["../../evil.bin", "/etc/passwd", ".."]) {
      const name = sanitizeDownloadFilename(hostile);
      assert.ok(!name.includes("/") && !name.includes("\\") && name !== ".." && name !== ".", name);
      const written = writePrivateFile(join(dir, name), Buffer.from("material"));
      assert.equal(written, join(realpath(dir), name));
    }
    assert.ok(!existsSync(join(dir, "..", "evil.bin")));
    // A second download landing on the same name never clobbers the first.
    assert.throws(() => writePrivateFile(join(dir, sanitizeDownloadFilename("..\\..\\evil.bin")), Buffer.from("other")),
      FileExistsError);
    assert.equal(readFileSync(join(dir, "evil.bin"), "utf8"), "material");
  });
});
