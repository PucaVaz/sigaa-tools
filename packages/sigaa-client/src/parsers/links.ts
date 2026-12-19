/**
 * Keep hyperlink targets when SIGAA rich text is flattened to plain text.
 * Mirrors sigaa/parsers/links.py.
 *
 * Teachers write links as `<a href="https://forms.gle/...">clique aqui</a>`;
 * plain text extraction would keep "clique aqui" and drop the only part that
 * matters.
 */
import { type Element, pySplit, pyStrip } from "../html/soup.js";

const EXTERNAL_SCHEMES = ["http://", "https://"];
const BARE_URL_RE = /https?:\/\/[^\s<>"')]+/g;
const BLOCK_TAGS = ["p", "li", "div", "tr", "h1", "h2", "h3", "h4", "h5", "h6"];
// Python's str.splitlines() boundaries.
const LINE_BOUNDARY_RE = /\r\n|[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/;

/**
 * Append each external href after its anchor text, in place.
 *
 * Returns the external hrefs found, in document order and without repeats.
 * An href already written out as the anchor text is not appended twice.
 */
export function inlineLinkTargets(element: Element): string[] {
  const hrefs: string[] = [];
  for (const anchor of element.findAll("a", { attrs: { href: true } })) {
    const href = pyStrip(anchor.attr("href"));
    if (!EXTERNAL_SCHEMES.some(scheme => href.startsWith(scheme))) continue;
    if (!hrefs.includes(href)) hrefs.push(href);
    if (!anchor.getText().includes(href)) anchor.append(` (${href})`);
  }
  return hrefs;
}

/**
 * Flatten rich text line by line, keeping every external URL it mentions.
 *
 * Links come from anchors and from URLs pasted as plain text, in order and
 * without repeats.
 */
export function textAndLinks(element: Element): [string, string[]] {
  const links = inlineLinkTargets(element);
  const text = blockText(element);
  for (const match of text.matchAll(BARE_URL_RE)) {
    if (!links.includes(match[0])) links.push(match[0]);
  }
  return [text, links];
}

/**
 * One line per paragraph, list item or `<br>`; inline tags stay inline.
 *
 * Splitting on every tag would put an anchor's text and its target on lines
 * of their own, away from the sentence they belong to.
 */
function blockText(element: Element): string {
  for (const lineBreak of element.findAll("br")) lineBreak.replaceWith("\n");
  for (const block of element.findAll(BLOCK_TAGS)) block.append("\n");
  const lines = element.getText().split(LINE_BOUNDARY_RE).map(line => pySplit(line).join(" "));
  return lines.filter(line => line !== "").join("\n");
}
