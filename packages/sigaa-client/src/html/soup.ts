/**
 * A small BeautifulSoup-compatible document model for SIGAA parsers.
 *
 * The Python reference parses with BeautifulSoup over lxml. parse5 builds an
 * HTML5 tree, which differs from lxml in one way that matters to selectors:
 * HTML5 inserts elements the markup never wrote (a `<tbody>` in every table, a
 * `<tr>` around stray cells). lxml does not, so elements without a source
 * location are unwrapped here, keeping their children in place. Every SIGAA
 * fixture then yields the same element tree under both parsers.
 */
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";

import { selectAll } from "./selector.js";

type P5Node = DefaultTreeAdapterMap["node"];
type P5Element = DefaultTreeAdapterMap["element"];

/** Elements whose strings BeautifulSoup excludes from an ancestor's text. */
const NON_TEXT_CONTAINERS = new Set(["script", "style", "template"]);
/** Elements HTML5 implies that lxml creates too, so they stay. */
const KEPT_IMPLIED = new Set(["html", "head", "body"]);
/** Attributes BeautifulSoup splits into a list of tokens. */
const MULTI_VALUED = new Set(["class", "rel", "rev", "accept-charset", "headers", "accesskey", "dropzone"]);

/** Python's `str.isspace()` set, which `str.split()` and `str.strip()` use. */
export const PY_WHITESPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const STRIP_RE = new RegExp(`^[${PY_WHITESPACE}]+|[${PY_WHITESPACE}]+$`, "g");
const SPLIT_RE = new RegExp(`[${PY_WHITESPACE}]+`);

/** Python `str.strip()`. */
export function pyStrip(value: string): string {
  return value.replace(STRIP_RE, "");
}

/** Python `str.split()` with no separator. */
export function pySplit(value: string): string[] {
  return value.split(SPLIT_RE).filter(part => part !== "");
}

export type TextKind = "text" | "comment" | "cdata" | "doctype";

export class TextNode {
  parent: Element | null = null;
  constructor(readonly data: string, readonly kind: TextKind = "text") {}

  get nextSibling(): Node | null { return sibling(this, 1); }
  get previousSibling(): Node | null { return sibling(this, -1); }
  toString(): string { return this.data; }
}

export type Node = Element | TextNode;

export type NameMatcher = string | readonly string[] | RegExp | true | ((element: Element) => boolean);
export type ValueMatcher = string | readonly string[] | RegExp | boolean;

export interface FindOptions {
  /** Attribute filters, as BeautifulSoup's `attrs=` or keyword arguments. */
  attrs?: Readonly<Record<string, ValueMatcher>>;
  /** BeautifulSoup's `class_=`: matches any single class or the whole value. */
  class?: ValueMatcher;
  /** BeautifulSoup's `string=` on a tag: matches the tag's `.string`. */
  string?: string | RegExp;
  /** `false` limits the search to direct children. */
  recursive?: boolean;
}

export class Element {
  parent: Element | null = null;
  readonly children: Node[] = [];
  private readonly attributes: Map<string, string>;

  constructor(readonly name: string, attributes: Iterable<[string, string]> = []) {
    this.attributes = new Map(attributes);
  }

  /** Attribute value as written (BeautifulSoup's `get` for single-valued attributes). */
  get(name: string): string | undefined {
    const value = this.attributes.get(name);
    if (value === undefined || !MULTI_VALUED.has(name)) return value;
    return this.tokens(name).join(" ");
  }

  /** Attribute value or `fallback`, like Python's `tag.get(name, fallback)`. */
  attr(name: string, fallback = ""): string {
    return this.get(name) ?? fallback;
  }

  has(name: string): boolean {
    return this.attributes.has(name);
  }

  /** Tokens of a multi-valued attribute, as BeautifulSoup's list value. */
  tokens(name: string): string[] {
    const value = this.attributes.get(name);
    return value === undefined ? [] : pySplit(value);
  }

  /** BeautifulSoup's `tag.get("class", [])`. */
  get classes(): string[] {
    return this.tokens("class");
  }

  get attributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  get childElements(): Element[] {
    return this.children.filter((child): child is Element => child instanceof Element);
  }

  *descendants(): Generator<Node> {
    for (const child of this.children) {
      yield child;
      if (child instanceof Element) yield* child.descendants();
    }
  }

  *descendantElements(): Generator<Element> {
    for (const node of this.descendants()) {
      if (node instanceof Element) yield node;
    }
  }

  get nextSibling(): Node | null { return sibling(this, 1); }
  get previousSibling(): Node | null { return sibling(this, -1); }

  /** Siblings after this node, nearest first (BeautifulSoup's `next_siblings`). */
  nextSiblings(): Node[] { return siblings(this, 1); }
  /** Siblings before this node, nearest first (BeautifulSoup's `previous_siblings`). */
  previousSiblings(): Node[] { return siblings(this, -1); }

  /** Strings BeautifulSoup's `get_text` would join, in document order. */
  strings(): string[] {
    const ownIsContainer = NON_TEXT_CONTAINERS.has(this.name);
    const result: string[] = [];
    const visit = (element: Element, insideContainer: boolean) => {
      for (const child of element.children) {
        if (child instanceof Element) {
          visit(child, insideContainer || NON_TEXT_CONTAINERS.has(child.name));
        } else if (child.kind === "text" && insideContainer === ownIsContainer) {
          result.push(child.data);
        }
      }
    };
    visit(this, ownIsContainer);
    return result;
  }

  /** BeautifulSoup's `get_text(separator, strip=...)`. */
  getText(separator = "", strip = false): string {
    const parts = this.strings();
    if (!strip) return parts.join(separator);
    return parts.map(pyStrip).filter(part => part !== "").join(separator);
  }

  /** BeautifulSoup's `stripped_strings`. */
  strippedStrings(): string[] {
    return this.strings().map(pyStrip).filter(part => part !== "");
  }

  /** BeautifulSoup's `.string`: the only string under a chain of single children. */
  get string(): string | null {
    if (this.children.length !== 1) return null;
    const only = this.children[0];
    return only instanceof Element ? only.string : only.data;
  }

  select(selector: string): Element[] {
    return selectAll(this, selector);
  }

  selectOne(selector: string): Element | null {
    return this.select(selector)[0] ?? null;
  }

  findAll(name?: NameMatcher | null, options: FindOptions & { limit?: number } = {}): Element[] {
    const candidates = options.recursive === false ? this.childElements : this.descendantElements();
    const found: Element[] = [];
    for (const element of candidates) {
      if (!matches(element, name, options)) continue;
      found.push(element);
      if (options.limit !== undefined && found.length >= options.limit) break;
    }
    return found;
  }

  find(name?: NameMatcher | null, options: FindOptions = {}): Element | null {
    return this.findAll(name, { ...options, limit: 1 })[0] ?? null;
  }

  /** BeautifulSoup's `find(string=pattern)`: the first matching descendant string. */
  findString(pattern: string | RegExp): TextNode | null {
    for (const node of this.descendants()) {
      if (node instanceof TextNode && node.kind === "text" && textMatches(node.data, pattern)) return node;
    }
    return null;
  }

  findParent(name?: NameMatcher | null, options: FindOptions = {}): Element | null {
    return findParent(this, name, options);
  }

  findParents(name?: NameMatcher | null, options: FindOptions = {}): Element[] {
    const found: Element[] = [];
    for (let node = this.parent; node && node.name !== DOCUMENT_NAME; node = node.parent) {
      if (matches(node, name, options)) found.push(node);
    }
    return found;
  }

  /** BeautifulSoup's `find_next`: the first matching element after this one in document order. */
  findNext(name?: NameMatcher | null, options: FindOptions = {}): Element | null {
    for (const element of elementsAfter(this)) {
      if (matches(element, name, options)) return element;
    }
    return null;
  }

  findAllNext(name?: NameMatcher | null, options: FindOptions = {}): Element[] {
    return [...elementsAfter(this)].filter(element => matches(element, name, options));
  }

  findNextSibling(name?: NameMatcher | null, options: FindOptions = {}): Element | null {
    return firstMatching(this.nextSiblings(), name, options);
  }

  findPreviousSibling(name?: NameMatcher | null, options: FindOptions = {}): Element | null {
    return firstMatching(this.previousSiblings(), name, options);
  }

  /** Remove this element from the tree (BeautifulSoup's `extract`/`decompose`). */
  extract(): this {
    detach(this);
    return this;
  }

  /** BeautifulSoup's `append`; a string becomes a new text node, never merged. */
  append(child: Node | string): void {
    const node = typeof child === "string" ? new TextNode(child) : child;
    detach(node);
    node.parent = this;
    this.children.push(node);
  }

  /** BeautifulSoup's `replace_with` for a single replacement. */
  replaceWith(replacement: Node | string): void {
    replaceNode(this, replacement);
  }
}

/** BeautifulSoup's `replace_with`, for elements and strings alike. */
export function replaceNode(node: Node, replacement: Node | string): void {
  const parent = node.parent;
  if (!parent) return;
  const next = typeof replacement === "string" ? new TextNode(replacement) : replacement;
  detach(next);
  parent.children[parent.children.indexOf(node)] = next;
  next.parent = parent;
  node.parent = null;
}

export const DOCUMENT_NAME = "[document]";

function sibling(node: Node, step: 1 | -1): Node | null {
  const parent = node.parent;
  if (!parent) return null;
  return parent.children[parent.children.indexOf(node) + step] ?? null;
}

function siblings(node: Node, step: 1 | -1): Node[] {
  const parent = node.parent;
  if (!parent) return [];
  const index = parent.children.indexOf(node);
  return step === 1 ? parent.children.slice(index + 1) : parent.children.slice(0, index).reverse();
}

function detach(node: Node): void {
  const parent = node.parent;
  if (!parent) return;
  parent.children.splice(parent.children.indexOf(node), 1);
  node.parent = null;
}

function firstMatching(nodes: Node[], name: NameMatcher | null | undefined, options: FindOptions): Element | null {
  for (const node of nodes) {
    if (node instanceof Element && matches(node, name, options)) return node;
  }
  return null;
}

/** Shared with text helpers: `find_parent` from any node, strings included. */
/** BeautifulSoup's `previous_elements`: every earlier node, nearest first. */
export function* previousElements(node: Node): Generator<Node> {
  for (let current: Node | null = node; current?.parent; current = current.parent) {
    for (const before of siblings(current, -1)) yield* reversedSubtree(before);
    if (current.parent.name !== DOCUMENT_NAME) yield current.parent;
  }
}

/** BeautifulSoup's `next_elements`: every later node in document order. */
export function* nextElements(node: Node): Generator<Node> {
  if (node instanceof Element) yield* node.descendants();
  for (let current: Node | null = node; current?.parent; current = current.parent) {
    for (const after of siblings(current, 1)) {
      yield after;
      if (after instanceof Element) yield* after.descendants();
    }
  }
}

function* reversedSubtree(node: Node): Generator<Node> {
  if (node instanceof Element) {
    for (let index = node.children.length - 1; index >= 0; index--) yield* reversedSubtree(node.children[index]);
  }
  yield node;
}

export function findParent(node: Node, name?: NameMatcher | null, options: FindOptions = {}): Element | null {
  for (let parent = node.parent; parent && parent.name !== DOCUMENT_NAME; parent = parent.parent) {
    if (matches(parent, name, options)) return parent;
  }
  return null;
}

function* elementsAfter(start: Element): Generator<Element> {
  for (const node of start.descendants()) {
    if (node instanceof Element) yield node;
  }
  for (let node: Node | null = start; node; node = node.parent) {
    for (const next of siblings(node, 1)) {
      if (next instanceof Element) {
        yield next;
        yield* next.descendantElements();
      }
    }
  }
}

function textMatches(value: string, pattern: string | RegExp): boolean {
  if (typeof pattern === "string") return value === pattern;
  pattern.lastIndex = 0;
  return pattern.test(value);
}

function valueMatches(element: Element, attribute: string, matcher: ValueMatcher): boolean {
  if (typeof matcher === "boolean") return element.has(attribute) === matcher;
  const raw = element.get(attribute);
  if (raw === undefined) return false;
  const candidates = MULTI_VALUED.has(attribute) ? [raw, ...element.tokens(attribute)] : [raw];
  if (typeof matcher === "string") return candidates.includes(matcher);
  if (matcher instanceof RegExp) return candidates.some(value => textMatches(value, matcher));
  return candidates.some(value => matcher.includes(value));
}

function nameMatches(element: Element, name: NameMatcher | null | undefined): boolean {
  if (name === undefined || name === null || name === true) return true;
  if (typeof name === "string") return element.name === name;
  if (typeof name === "function") return name(element);
  if (name instanceof RegExp) return textMatches(element.name, name);
  return name.includes(element.name);
}

export function matches(element: Element, name: NameMatcher | null | undefined, options: FindOptions = {}): boolean {
  if (!nameMatches(element, name)) return false;
  if (options.class !== undefined && !valueMatches(element, "class", options.class)) return false;
  for (const [attribute, matcher] of Object.entries(options.attrs ?? {})) {
    if (!valueMatches(element, attribute, matcher)) return false;
  }
  if (options.string !== undefined) {
    const text = element.string;
    if (text === null || !textMatches(text, options.string)) return false;
  }
  return true;
}

function convert(node: P5Node, parent: Element): void {
  if (node.nodeName === "#text") {
    appendParsed(parent, new TextNode((node as DefaultTreeAdapterMap["textNode"]).value));
    return;
  }
  if (node.nodeName === "#comment") {
    appendParsed(parent, new TextNode((node as DefaultTreeAdapterMap["commentNode"]).data, "comment"));
    return;
  }
  if (!("tagName" in node)) return;
  const source = node as P5Element;
  const implied = !source.sourceCodeLocation && !KEPT_IMPLIED.has(source.tagName);
  let target = parent;
  if (!implied) {
    target = new Element(source.tagName, source.attrs.map(({ name, value }) => [name, value]));
    appendParsed(parent, target);
  }
  const content = source.tagName === "template"
    ? (source as DefaultTreeAdapterMap["template"]).content.childNodes
    : source.childNodes;
  for (const child of content) convert(child, target);
}

function appendParsed(parent: Element, child: Node): void {
  const last = parent.children.at(-1);
  // Unwrapping an implied element can leave two strings side by side; lxml
  // would have produced one.
  if (child instanceof TextNode && child.kind === "text" && last instanceof TextNode && last.kind === "text") {
    const merged = new TextNode(last.data + child.data);
    merged.parent = parent;
    parent.children[parent.children.length - 1] = merged;
    return;
  }
  child.parent = parent;
  parent.children.push(child);
}

/** Parse a page into a document root, like `BeautifulSoup(html, "lxml")`. */
export function parseHtml(html: string): Element {
  const document = new Element(DOCUMENT_NAME);
  const tree = parse(html, { sourceCodeLocationInfo: true });
  for (const child of tree.childNodes) convert(child, document);
  return document;
}
