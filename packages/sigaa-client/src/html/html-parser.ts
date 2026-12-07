/**
 * The text of a page as `BeautifulSoup(markup, "html.parser").get_text(sep)`
 * sees it. Ports the parts of Python's `html.parser.HTMLParser` (Python 3.13)
 * and bs4's tree builder that decide which strings exist and how they split:
 * no tree reordering, raw-text script/style, bs4's whitespace collapsing, and
 * the string types `get_text` leaves out (comments, doctypes, processing
 * instructions, and anything inside script, style, template, rt or rp).
 *
 * Only the onboarding privacy scanner needs this; parsers use the lxml-like
 * `parseHtml`.
 */
import { htmlUnescape } from "./unescape.js";

const INTERESTING_NORMAL_RE = /[&<]/g;
const INCOMPLETE_RE = /&[a-zA-Z#]/y;
const ENTITYREF_RE = /&([a-zA-Z][-.a-zA-Z0-9]*)[^a-zA-Z0-9]/y;
const CHARREF_RE = /&#(?:[0-9]+|[xX][0-9a-fA-F]+)[^0-9a-fA-F]/y;
const INCOMPLETE_CHARREF_RE = /&#(?:[0-9]|[xX][0-9a-fA-F])/y;
const STARTTAGOPEN_RE = /<[a-zA-Z]/y;
const ENDTAGOPEN_RE = /<\/[a-zA-Z]/y;
const COMMENTCLOSE_RE = /--!?>/g;
const COMMENTABRUPTCLOSE_RE = /-?>/y;
const TAGFIND_TOLERANT_RE = /([a-zA-Z][^\t\n\r\f />]*)(?:[\t\n\r\f ]|\/(?!>))*/y;
const ATTRFIND_TOLERANT_RE =
  /((?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*)([\t\n\r\f ]*=[\t\n\r\f ]*('[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?(?:[\t\n\r\f ]|\/(?!>))*/y;
const LOCATETAGEND_RE =
  /[a-zA-Z][^\t\n\r\f />]*[\t\n\r\f /]*(?:(?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*(?:[\t\n\r\f ]*=[\t\n\r\f ]*(?:'[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?[\t\n\r\f /]*)*>?/y;
const DECIMAL_WITH_DATA_RE = /^([0-9]+)(.*)$/s;
const HEX_WITH_DATA_RE = /^([0-9a-f]+)(.*)$/s;

const CDATA_CONTENT_ELEMENTS = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes"]);
const RCDATA_CONTENT_ELEMENTS = new Set(["textarea", "title"]);
// bs4's HTMLTreeBuilder tables.
const EMPTY_ELEMENT_TAGS = new Set([
  "area", "base", "basefont", "bgsound", "br", "col", "command", "embed", "frame", "hr", "image", "img",
  "input", "isindex", "keygen", "link", "menuitem", "meta", "nextid", "param", "source", "spacer", "track", "wbr",
]);
const PRESERVE_WHITESPACE_TAGS = new Set(["pre", "textarea"]);
const STRING_CONTAINER_TAGS = new Set(["rt", "rp", "style", "script", "template"]);
const ASCII_SPACES_RE = /^[ \n\t\f\r]*$/;
const MAX_CODE_POINT = 0x10ffff;
const SURROGATE_START = 0xd800;
const SURROGATE_END = 0xdfff;
const REPLACEMENT = "�";
const DECIMAL = 10;
const HEX = 16;

type StringKind = "text" | "cdata" | "excluded";

interface ParsedString {
  text: string;
  included: boolean;
}

function stickyMatch(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function searchFrom(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/** bs4's `HTML_ENTITY_TO_CHARACTER`: every HTML5 entity name, matched exactly. */
function entityCharacter(name: string): string | null {
  const reference = `&${name};`;
  const decoded = htmlUnescape(reference);
  if (decoded === reference) return null;
  // A longest-prefix decode leaves the rest of the name and the semicolon.
  if (Array.from(decoded).length >= 2 && decoded.endsWith(`${name.at(-1)};`)) return null;
  return decoded;
}

/** bs4's numeric reference handling (`UnicodeDammit.numeric_character_reference`). */
function numericCharacter(code: number): string {
  if (code === 0 || code > MAX_CODE_POINT || (code >= SURROGATE_START && code <= SURROGATE_END)) return REPLACEMENT;
  if (code >= 0x80 && code <= 0x9f) return htmlUnescape(`&#${code};`);
  return String.fromCodePoint(code);
}

/** bs4's `_dereference_numeric_character_reference`: [character, extra data]. */
function dereferenceCharref(name: string): [string, string] {
  let digits = name;
  let base = DECIMAL;
  let pattern = DECIMAL_WITH_DATA_RE;
  if (name.startsWith("x") || name.startsWith("X")) {
    digits = name.slice(1);
    base = HEX;
    pattern = HEX_WITH_DATA_RE;
  }
  const valid = base === HEX ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/;
  if (valid.test(digits)) return [numericCharacter(Number.parseInt(digits, base)), ""];
  const match = pattern.exec(digits);
  if (match === null) return ["", name];
  return [numericCharacter(Number.parseInt(match[1], base)), match[2]];
}

class SoupStrings {
  readonly strings: ParsedString[] = [];
  private readonly openTags: string[] = [];
  private currentData: string[] = [];
  private readonly alreadyClosedEmpty: string[] = [];

  data(text: string): void {
    this.currentData.push(text);
  }

  endData(kind: StringKind = "text"): void {
    if (this.currentData.length === 0) return;
    let text = this.currentData.join("");
    this.currentData = [];
    if (ASCII_SPACES_RE.test(text) && !this.openTags.some(tag => PRESERVE_WHITESPACE_TAGS.has(tag))) {
      text = text.includes("\n") ? "\n" : " ";
    }
    const inContainer = this.openTags.some(tag => STRING_CONTAINER_TAGS.has(tag));
    this.strings.push({ text, included: kind !== "excluded" && !inContainer });
  }

  /** A string object of its own (comment, doctype, CDATA, ...). */
  separate(text: string, kind: StringKind): void {
    this.endData();
    this.data(text);
    this.endData(kind);
  }

  startTag(name: string, selfClosing: boolean): void {
    this.endData();
    this.openTags.push(name);
    if (EMPTY_ELEMENT_TAGS.has(name) && !selfClosing) {
      this.closeTag(name);
      this.alreadyClosedEmpty.push(name);
    }
    if (selfClosing) this.closeTag(name);
  }

  endTag(name: string): void {
    const closed = this.alreadyClosedEmpty.indexOf(name);
    if (closed !== -1) {
      this.alreadyClosedEmpty.splice(closed, 1);
      return;
    }
    this.closeTag(name);
  }

  private closeTag(name: string): void {
    this.endData();
    const index = this.openTags.lastIndexOf(name);
    if (index !== -1) this.openTags.length = index;
  }
}

class HtmlParser {
  private rawdata = "";
  private cdataElem: string | null = null;
  private escapable = true;

  constructor(private readonly soup: SoupStrings) {}

  feed(data: string): void {
    this.rawdata += data;
    this.goahead(false);
  }

  close(): void {
    this.goahead(true);
  }

  private interesting(): RegExp {
    if (this.cdataElem === null) return INTERESTING_NORMAL_RE;
    const endTag = `</${this.cdataElem}(?=[\\t\\n\\r\\f />])`;
    return new RegExp(this.escapable ? `&|${endTag}` : endTag, "gi");
  }

  private goahead(end: boolean): void {
    const rawdata = this.rawdata;
    const n = rawdata.length;
    let i = 0;
    while (i < n) {
      let j: number;
      const match = searchFrom(this.interesting(), rawdata, i);
      if (match) j = match.index;
      else if (this.cdataElem !== null) break;
      else j = n;
      if (i < j) this.soup.data(rawdata.slice(i, j));
      i = j;
      if (i === n) break;
      if (rawdata.startsWith("<", i)) {
        let k: number;
        if (stickyMatch(STARTTAGOPEN_RE, rawdata, i)) k = this.parseStarttag(i);
        else if (rawdata.startsWith("</", i)) k = this.parseEndtag(i);
        else if (rawdata.startsWith("<!--", i)) k = this.parseComment(i);
        else if (rawdata.startsWith("<?", i)) k = this.parsePi(i);
        else if (rawdata.startsWith("<!", i)) k = this.parseHtmlDeclaration(i);
        else if (i + 1 < n || end) {
          this.soup.data("<");
          k = i + 1;
        } else break;
        if (k < 0) {
          if (!end) break;
          this.unterminatedAtEnd(i);
          k = n;
        }
        i = k;
      } else if (rawdata.startsWith("&#", i)) {
        const charref = stickyMatch(CHARREF_RE, rawdata, i);
        if (charref) {
          this.handleCharref(charref[0].slice(2, -1));
          let k = i + charref[0].length;
          if (!rawdata.startsWith(";", k - 1)) k -= 1;
          i = k;
          continue;
        }
        if (stickyMatch(INCOMPLETE_CHARREF_RE, rawdata, i)) {
          if (end) {
            this.handleCharref(rawdata.slice(i + 2));
            i = n;
          }
          break;
        } else if (i + 3 < n) {
          this.soup.data("&#");
          i += 2;
        } else break;
      } else if (rawdata.startsWith("&", i)) {
        const entityref = stickyMatch(ENTITYREF_RE, rawdata, i);
        if (entityref) {
          this.handleEntityref(entityref[1]);
          let k = i + entityref[0].length;
          if (!rawdata.startsWith(";", k - 1)) k -= 1;
          i = k;
          continue;
        }
        if (stickyMatch(INCOMPLETE_RE, rawdata, i)) {
          if (end) {
            this.handleEntityref(rawdata.slice(i + 1));
            i = n;
          }
          break;
        } else if (i + 1 < n) {
          this.soup.data("&");
          i += 1;
        } else break;
      }
    }
    if (end && i < n) {
      this.soup.data(rawdata.slice(i, n));
      i = n;
    }
    this.rawdata = rawdata.slice(i);
  }

  private unterminatedAtEnd(i: number): void {
    const rawdata = this.rawdata;
    const n = rawdata.length;
    if (stickyMatch(STARTTAGOPEN_RE, rawdata, i)) return;
    if (rawdata.startsWith("</", i)) {
      if (i + 2 === n) this.soup.data("</");
      else if (!stickyMatch(ENDTAGOPEN_RE, rawdata, i)) this.soup.separate(rawdata.slice(i + 2), "excluded");
    } else if (rawdata.startsWith("<!--", i)) {
      let j = n;
      for (const suffix of ["--!", "--", "-"]) {
        if (rawdata.endsWith(suffix) && n - suffix.length >= i + 4) {
          j -= suffix.length;
          break;
        }
      }
      this.soup.separate(rawdata.slice(i + 4, j), "excluded");
    } else if (rawdata.startsWith("<![CDATA[", i)) {
      this.unknownDecl(rawdata.slice(i + 3));
    } else {
      // Doctypes, bogus comments and processing instructions alike are strings get_text skips.
      this.soup.separate("", "excluded");
    }
  }

  private handleCharref(name: string): void {
    const [character, extra] = dereferenceCharref(name);
    this.soup.data(character);
    this.soup.data(extra);
  }

  private handleEntityref(name: string): void {
    this.soup.data(entityCharacter(name) ?? `&${name}`);
  }

  private unknownDecl(data: string): void {
    if (data.toUpperCase().startsWith("CDATA[")) this.soup.separate(data.slice("CDATA[".length), "cdata");
    else this.soup.separate(data, "excluded");
  }

  private parseHtmlDeclaration(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.startsWith("<!--", i)) return this.parseComment(i);
    if (rawdata.startsWith("<![CDATA[", i)) {
      const j = rawdata.indexOf("]]>", i + 9);
      if (j < 0) return -1;
      this.unknownDecl(rawdata.slice(i + 3, j));
      return j + 3;
    }
    if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const gtpos = rawdata.indexOf(">", i + 9);
      if (gtpos === -1) return -1;
      this.soup.separate(rawdata.slice(i + 2, gtpos), "excluded");
      return gtpos + 1;
    }
    return this.parseBogusComment(i);
  }

  private parseComment(i: number): number {
    const rawdata = this.rawdata;
    const close = searchFrom(COMMENTCLOSE_RE, rawdata, i + 4) ?? stickyMatch(COMMENTABRUPTCLOSE_RE, rawdata, i + 4);
    if (!close) return -1;
    this.soup.separate(rawdata.slice(i + 4, close.index), "excluded");
    return close.index + close[0].length;
  }

  private parseBogusComment(i: number): number {
    const pos = this.rawdata.indexOf(">", i + 2);
    if (pos === -1) return -1;
    this.soup.separate(this.rawdata.slice(i + 2, pos), "excluded");
    return pos + 1;
  }

  private parsePi(i: number): number {
    const pos = this.rawdata.indexOf(">", i + 2);
    if (pos === -1) return -1;
    this.soup.separate(this.rawdata.slice(i + 2, pos), "excluded");
    return pos + 1;
  }

  private parseStarttag(i: number): number {
    const rawdata = this.rawdata;
    const located = stickyMatch(LOCATETAGEND_RE, rawdata, i + 1)!;
    const endpos = i + 1 + located[0].length;
    if (rawdata[endpos - 1] !== ">") return -1;

    const tagMatch = stickyMatch(TAGFIND_TOLERANT_RE, rawdata, i + 1)!;
    let k = i + 1 + tagMatch[0].length;
    const tag = tagMatch[1].toLowerCase();
    while (k < endpos) {
      const attribute = stickyMatch(ATTRFIND_TOLERANT_RE, rawdata, k);
      if (!attribute || attribute[0].length === 0) break;
      k += attribute[0].length;
    }
    const tail = rawdata.slice(k, endpos).trim();
    if (tail !== ">" && tail !== "/>") {
      this.soup.data(rawdata.slice(i, endpos));
      return endpos;
    }
    if (tail.endsWith("/>")) {
      this.soup.startTag(tag, true);
    } else {
      this.soup.startTag(tag, false);
      if (CDATA_CONTENT_ELEMENTS.has(tag) || tag === "plaintext") this.setCdataMode(tag, false);
      else if (RCDATA_CONTENT_ELEMENTS.has(tag)) this.setCdataMode(tag, true);
    }
    return endpos;
  }

  private setCdataMode(tag: string, escapable: boolean): void {
    this.cdataElem = tag;
    this.escapable = escapable;
  }

  private parseEndtag(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.indexOf(">", i + 2) < 0) return -1;
    if (!stickyMatch(ENDTAGOPEN_RE, rawdata, i)) {
      if (rawdata.slice(i + 2, i + 3) === ">") return i + 3;
      return this.parseBogusComment(i);
    }
    const located = stickyMatch(LOCATETAGEND_RE, rawdata, i + 2)!;
    const j = i + 2 + located[0].length;
    if (rawdata[j - 1] !== ">") return -1;
    const tag = stickyMatch(TAGFIND_TOLERANT_RE, rawdata, i + 2)![1].toLowerCase();
    this.soup.endTag(tag);
    this.cdataElem = null;
    this.escapable = true;
    return j;
  }
}

/** The strings `get_text` would join for `BeautifulSoup(markup, "html.parser")`. */
export function htmlParserStrings(markup: string): string[] {
  const soup = new SoupStrings();
  const parser = new HtmlParser(soup);
  parser.feed(markup);
  parser.close();
  soup.endData();
  return soup.strings.filter(string => string.included).map(string => string.text);
}
