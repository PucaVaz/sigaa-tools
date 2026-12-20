/**
 * Page text of a PDF the way pypdf's `page.extract_text(extraction_mode=
 * "layout")` returns it, for documents read from memory. Zero dependencies:
 * a port of the parts of pypdf that layout-mode extraction uses.
 */
import { type Font, fontFromResource } from "./font.js";
import { layoutText, parseContentStream } from "./layout.js";
import { PdfDict, PdfReadError, PdfStream } from "./objects.js";
import { PdfDocument } from "./reader.js";

export { PdfDocument } from "./reader.js";

/** `_layout_mode_fonts`: fonts from the page resources, then each ancestor's, later ones winning. */
function pageFonts(doc: PdfDocument, page: PdfDict): Map<string, Font> {
  const fonts = new Map<string, Font>();
  const visited = new Set<PdfDict>();
  let node: PdfDict = page;
  for (;;) {
    if (visited.has(node)) break;
    visited.add(node);
    const resources = doc.item(node, "/Resources") ?? new PdfDict();
    if (!(resources instanceof PdfDict)) throw new PdfReadError("invalid /Resources");
    if (resources.has("/Font")) {
      const fontDict = doc.item(resources, "/Font");
      if (!(fontDict instanceof PdfDict)) throw new PdfReadError("invalid /Font resources");
      for (const name of fontDict.entries.keys()) fonts.set(name, fontFromResource(doc, doc.item(fontDict, name)));
    }
    if (!node.has("/Parent")) break;
    const parent = doc.item(node, "/Parent");
    if (!(parent instanceof PdfDict)) throw new PdfReadError("invalid /Parent");
    node = parent;
  }
  return fonts;
}

/** `ContentStream(page["/Contents"])`: one stream, or an array of streams joined by newlines. */
function pageContent(doc: PdfDocument, page: PdfDict): Uint8Array {
  if (!page.has("/Contents")) throw new PdfReadError("page has no /Contents");
  const contents = doc.item(page, "/Contents");
  if (contents instanceof PdfStream) return doc.streamData(contents);
  if (!Array.isArray(contents)) throw new PdfReadError("invalid /Contents");
  const parts: number[] = [];
  for (const entry of contents) {
    const stream = doc.resolve(entry);
    if (stream === null) continue;
    if (stream instanceof PdfStream) parts.push(...doc.streamData(stream));
    if (parts.length === 0 || parts[parts.length - 1] !== 0x0a) parts.push(0x0a);
  }
  return Uint8Array.from(parts);
}

/** One page's layout-mode text. */
export function pageLayoutText(doc: PdfDocument, page: PdfDict): string {
  const fonts = pageFonts(doc, page);
  return layoutText(parseContentStream(pageContent(doc, page)), fonts);
}

/** Every page's layout-mode text, as `[page.extract_text(extraction_mode="layout") for page in reader.pages]`. */
export function extractLayoutText(content: Uint8Array): string[] {
  const doc = new PdfDocument(content);
  return doc.pages.map(page => pageLayoutText(doc, page));
}
