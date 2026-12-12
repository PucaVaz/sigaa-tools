// Python's textwrap.wrap/fill with the defaults argparse uses (break long
// words, break on hyphens, drop whitespace at line edges), so help text wraps
// at exactly the reference's columns. Lengths count code points, like len().

const WHITESPACE = "\\t\\n\\x0b\\x0c\\r ";
const WS = `[${WHITESPACE}]`;
const NOT_WS = `[^${WHITESPACE}]`;
// Python's \w on str: letters, numbers and the underscore.
const WORD = "[\\p{L}\\p{N}_]";
const WORD_PUNCT = "[\\p{L}\\p{N}_!\"'&.,?]";
// `[^\d\W]`: a word character that is not a decimal digit.
const LETTER = "[\\p{L}\\p{Nl}\\p{No}_]";

// TextWrapper.wordsep_re: whitespace runs, em-dashes between words, and words
// split after the hyphens of hyphenated words.
const WORD_SEPARATOR = new RegExp(
  `(${WS}+`
  + `|(?<=${WORD_PUNCT})-{2,}(?=${WORD})`
  + `|${NOT_WS}+?(?:-(?:(?<=${LETTER}{2}-)|(?<=${LETTER}-${LETTER}-))(?=${LETTER}-?${LETTER})`
  + `|(?=${WS}|$)`
  + `|(?<=${WORD_PUNCT})(?=-{2,}${WORD})))`,
  "u",
);

export function codePointLength(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return length;
}

function isBlank(text: string): boolean {
  return text.trim() === "";
}

function split(text: string): string[] {
  return text.split(WORD_SEPARATOR).filter(chunk => chunk);
}

/** TextWrapper._handle_long_word: put as much of an over-long chunk as fits. */
function handleLongWord(reversedChunks: string[], currentLine: string[], currentLength: number, width: number): void {
  const spaceLeft = width < 1 ? 1 : width - currentLength;
  if (spaceLeft > 0) {
    const chunk = Array.from(reversedChunks[reversedChunks.length - 1]);
    let end = spaceLeft;
    if (chunk.length > spaceLeft) {
      const hyphen = chunk.slice(0, spaceLeft).lastIndexOf("-");
      if (hyphen > 0 && chunk.slice(0, hyphen).some(char => char !== "-")) end = hyphen + 1;
    }
    currentLine.push(chunk.slice(0, end).join(""));
    reversedChunks[reversedChunks.length - 1] = chunk.slice(end).join("");
  } else if (!currentLine.length) {
    currentLine.push(reversedChunks.pop() as string);
  }
}

export function wrap(text: string, width: number, initialIndent = "", subsequentIndent = ""): string[] {
  const chunks = split(text.replace(/[\t\n\x0b\x0c\r]/g, " ")).reverse();
  const lines: string[] = [];
  while (chunks.length) {
    const currentLine: string[] = [];
    let currentLength = 0;
    const indent = lines.length ? subsequentIndent : initialIndent;
    const lineWidth = width - codePointLength(indent);
    if (isBlank(chunks[chunks.length - 1]) && lines.length) chunks.pop();
    while (chunks.length) {
      const length = codePointLength(chunks[chunks.length - 1]);
      if (currentLength + length > lineWidth) break;
      currentLine.push(chunks.pop() as string);
      currentLength += length;
    }
    if (chunks.length && codePointLength(chunks[chunks.length - 1]) > lineWidth) {
      handleLongWord(chunks, currentLine, currentLength, lineWidth);
      currentLength = currentLine.reduce((total, chunk) => total + codePointLength(chunk), 0);
    }
    if (currentLine.length && isBlank(currentLine[currentLine.length - 1])) {
      currentLength -= codePointLength(currentLine[currentLine.length - 1]);
      currentLine.pop();
    }
    if (currentLine.length) lines.push(indent + currentLine.join(""));
  }
  return lines;
}

export function fill(text: string, width: number, initialIndent = "", subsequentIndent = ""): string {
  return wrap(text, width, initialIndent, subsequentIndent).join("\n");
}
