/**
 * The CSS selector subset the SIGAA parsers use with soupsieve: type, `*`,
 * `#id`, `.class`, attribute tests (`[a]`, `=`, `*=`, `^=`, `$=`, `~=`, `|=`),
 * `:not(...)`, selector lists and the descendant, `>`, `+` and `~`
 * combinators. Anything else is refused rather than silently matching nothing.
 */
import type { Element } from "./soup.js";

const DOCUMENT_NAME = "[document]";

type AttributeOperator = "exists" | "=" | "*=" | "^=" | "$=" | "~=" | "|=";

interface AttributeTest {
  name: string;
  operator: AttributeOperator;
  value: string;
}

interface Compound {
  tag: string | null;
  ids: string[];
  classes: string[];
  attributes: AttributeTest[];
  negations: Complex[][];
}

type Combinator = " " | ">" | "+" | "~";

interface Step {
  compound: Compound;
  /** How this step relates to the step on its left; null for the leftmost. */
  combinator: Combinator | null;
}

type Complex = Step[];

// soupsieve compares `type` values case-insensitively in HTML documents.
const CASE_INSENSITIVE_ATTRIBUTES = new Set(["type"]);
const IDENTIFIER_RE = /^-?[_a-zA-Z -￿][-_a-zA-Z0-9 -￿]*/;
const cache = new Map<string, Complex[]>();

class SelectorSyntaxError extends Error {
  constructor(selector: string, position: number) {
    super(`unsupported CSS selector ${JSON.stringify(selector)} at offset ${position}`);
  }
}

class Parser {
  private position = 0;
  constructor(private readonly source: string) {}

  parseList(closing?: string): Complex[] {
    const list: Complex[] = [this.parseComplex(closing)];
    while (this.peek() === ",") {
      this.position++;
      list.push(this.parseComplex(closing));
    }
    return list;
  }

  done(): boolean {
    return this.position >= this.source.length;
  }

  private fail(): never {
    throw new SelectorSyntaxError(this.source, this.position);
  }

  private peek(): string {
    return this.source[this.position] ?? "";
  }

  private skipSpace(): boolean {
    const start = this.position;
    while (/\s/.test(this.peek())) this.position++;
    return this.position > start;
  }

  private parseComplex(closing?: string): Complex {
    this.skipSpace();
    const steps: Complex = [{ compound: this.parseCompound(), combinator: null }];
    for (;;) {
      const spaced = this.skipSpace();
      const next = this.peek();
      if (next === "" || next === "," || next === closing) return steps;
      let combinator: Combinator = " ";
      if (next === ">" || next === "+" || next === "~") {
        combinator = next;
        this.position++;
        this.skipSpace();
      } else if (!spaced) {
        this.fail();
      }
      steps.push({ compound: this.parseCompound(), combinator });
    }
  }

  private identifier(): string {
    const match = IDENTIFIER_RE.exec(this.source.slice(this.position));
    if (!match) this.fail();
    this.position += match[0].length;
    return match[0];
  }

  private parseCompound(): Compound {
    const compound: Compound = { tag: null, ids: [], classes: [], attributes: [], negations: [] };
    if (this.peek() === "*") {
      this.position++;
    } else if (IDENTIFIER_RE.test(this.source.slice(this.position))) {
      compound.tag = this.identifier().toLowerCase();
    }
    let parsedAny = compound.tag !== null || this.source[this.position - 1] === "*";
    for (;;) {
      const next = this.peek();
      if (next === "#") {
        this.position++;
        compound.ids.push(this.identifier());
      } else if (next === ".") {
        this.position++;
        compound.classes.push(this.identifier());
      } else if (next === "[") {
        this.position++;
        compound.attributes.push(this.parseAttribute());
      } else if (this.source.startsWith(":not(", this.position)) {
        this.position += ":not(".length;
        compound.negations.push(this.parseList(")"));
        this.skipSpace();
        if (this.peek() !== ")") this.fail();
        this.position++;
      } else {
        break;
      }
      parsedAny = true;
    }
    if (!parsedAny) this.fail();
    return compound;
  }

  private parseAttribute(): AttributeTest {
    this.skipSpace();
    const name = this.identifier().toLowerCase();
    this.skipSpace();
    if (this.peek() === "]") {
      this.position++;
      return { name, operator: "exists", value: "" };
    }
    const operatorMatch = /^(=|\*=|\^=|\$=|~=|\|=)/.exec(this.source.slice(this.position));
    if (!operatorMatch) this.fail();
    this.position += operatorMatch[0].length;
    this.skipSpace();
    const quote = this.peek();
    let value: string;
    if (quote === '"' || quote === "'") {
      const end = this.source.indexOf(quote, this.position + 1);
      if (end < 0) this.fail();
      value = this.source.slice(this.position + 1, end);
      this.position = end + 1;
    } else {
      value = this.identifier();
    }
    this.skipSpace();
    if (this.peek() !== "]") this.fail();
    this.position++;
    return { name, operator: operatorMatch[0] as AttributeOperator, value };
  }
}

function parseSelector(selector: string): Complex[] {
  const cached = cache.get(selector);
  if (cached) return cached;
  const parser = new Parser(selector.trim());
  const list = parser.parseList();
  if (!parser.done()) throw new SelectorSyntaxError(selector, 0);
  cache.set(selector, list);
  return list;
}

function attributeMatches(element: Element, test: AttributeTest): boolean {
  let actual = element.get(test.name);
  if (actual === undefined) return false;
  if (test.operator === "exists") return true;
  let expected = test.value;
  if (CASE_INSENSITIVE_ATTRIBUTES.has(test.name)) {
    actual = actual.toLowerCase();
    expected = expected.toLowerCase();
  }
  switch (test.operator) {
    case "=": return actual === expected;
    case "*=": return expected !== "" && actual.includes(expected);
    case "^=": return expected !== "" && actual.startsWith(expected);
    case "$=": return expected !== "" && actual.endsWith(expected);
    case "~=": return actual.split(/\s+/).includes(expected);
    case "|=": return actual === expected || actual.startsWith(`${expected}-`);
  }
}

function compoundMatches(element: Element, compound: Compound): boolean {
  if (compound.tag !== null && element.name !== compound.tag) return false;
  if (compound.ids.some(id => element.get("id") !== id)) return false;
  const classes = element.classes;
  if (compound.classes.some(name => !classes.includes(name))) return false;
  if (!compound.attributes.every(test => attributeMatches(element, test))) return false;
  return !compound.negations.some(list => list.some(complex => complexMatches(element, complex)));
}

function previousElementSiblings(element: Element): Element[] {
  return element.previousSiblings().filter((node): node is Element => "childElements" in node);
}

/**
 * Right-to-left match. Like soupsieve and browsers, ancestors outside the
 * queried element still count: `table.select("div td")` finds cells of a
 * table that sits inside a div.
 */
function complexMatches(element: Element, steps: Complex, index = steps.length - 1): boolean {
  const step = steps[index];
  if (!compoundMatches(element, step.compound)) return false;
  if (index === 0) return true;
  switch (step.combinator) {
    case ">": {
      const parent = element.parent;
      return parent !== null && parent.name !== DOCUMENT_NAME && complexMatches(parent, steps, index - 1);
    }
    case " ": {
      for (let ancestor = element.parent; ancestor && ancestor.name !== DOCUMENT_NAME; ancestor = ancestor.parent) {
        if (complexMatches(ancestor, steps, index - 1)) return true;
      }
      return false;
    }
    case "+": {
      const previous = previousElementSiblings(element)[0];
      return previous !== undefined && complexMatches(previous, steps, index - 1);
    }
    case "~":
      return previousElementSiblings(element).some(previous => complexMatches(previous, steps, index - 1));
    default:
      return false;
  }
}

/** Every descendant of `root` matching `selector`, in document order. */
export function selectAll(root: Element, selector: string): Element[] {
  const list = parseSelector(selector);
  const found: Element[] = [];
  for (const element of root.descendantElements()) {
    if (list.some(complex => complexMatches(element, complex))) found.push(element);
  }
  return found;
}
