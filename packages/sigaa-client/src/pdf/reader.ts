/**
 * Cross-reference, object and page-tree reading, ported from pypdf's
 * `PdfReader` in non-strict mode (`strict=False`, as parse_cra_pdf opens
 * transcripts): broken xref tables are rebuilt by scanning for objects, and
 * whatever pypdf rejects still fails here.
 */
import { decodeStreamData } from "./filters.js";
import {
  ascii, ByteStream, EOF, indexOfBytes, isPdfWhitespace, type ObjectSource, PdfDict, PdfName, PdfReadError,
  PdfRef, PdfStream, PdfStreamError, PdfString, type PdfValue, isTruthy, readNonWhitespace, readNumber, readObject, readUntilWhitespace, skipOverComment,
  skipOverWhitespace,
} from "./objects.js";

const EOF_MARKER = "%%EOF";
const TRUNCATED_EOF_MARKERS = ["%%EO", "%%E", "%%", "%"];
const STARTXREF = "startxref";
const MAX_STARTXREF_RECOVERY_LINES = 1000;
const XREF_ENTRY_LENGTH = 20;
const FREE_GENERATION = 65535;
const XREF_LOOKAROUND_BACK = 11;
const XREF_LOOKAROUND_LENGTH = 20;
const XREF_STREAM_LOOKAHEAD = 25;
const MAX_INTEGER_BYTES = 8;
const XREF_STREAM_TRAILER_KEYS = ["/Root", "/Encrypt", "/Info", "/ID", "/Size"];
const INHERITABLE_PAGE_ATTRIBUTES = ["/Resources", "/MediaBox", "/CropBox", "/Rotate"];
const SUPPORTED_ENCRYPTION_VERSIONS = new Set([1, 2, 3, 4, 5]);
const ALLOWED_CRYPT_METHODS = new Set(["/Identity", "/V2", "/AESV2", "/AESV3"]);
const ENCRYPTION_V4 = 4;
// pypdf guards its own parsing loops with limits; a crafted file must not spin forever here either.
const MAX_XREF_SUBSECTIONS = 100_000;
const CR = 0x0d;
const LF = 0x0a;

const isLineBreak = (byte: number) => byte === CR || byte === LF;
const isDigitByte = (byte: number) => byte >= 0x30 && byte <= 0x39;

/** Python's `int(bytes)`: surrounding ASCII whitespace allowed, nothing else. */
function pyInt(data: Uint8Array | string): number {
  const text = typeof data === "string" ? data : ascii(data);
  const match = /^[\t\n\x0b\x0c\r ]*([+-]?\d+)[\t\n\x0b\x0c\r ]*$/.exec(text);
  if (match === null) throw new PdfReadError("invalid literal for int()");
  return Number(match[1]);
}

/** `read_previous_line`: the line ending before the current position; the stream moves to its end. */
function readPreviousLine(stream: ByteStream): Uint8Array {
  const end = stream.tell();
  if (end === 0) throw new PdfStreamError("Stream has ended unexpectedly");
  let index = end - 1;
  while (index >= 0 && !isLineBreak(stream.data[index])) index--;
  if (index < 0) {
    stream.seek(0);
    return stream.data.subarray(0, end);
  }
  const line = stream.data.subarray(index + 1, end);
  while (index >= 0 && isLineBreak(stream.data[index])) index--;
  stream.seek(index + 1);
  return line;
}

const startsWith = (data: Uint8Array, text: string) => ascii(data.subarray(0, text.length)) === text;

function asciiStrip(data: Uint8Array): string {
  return ascii(data).replace(/^[\t\n\x0b\x0c\r ]+|[\t\n\x0b\x0c\r ]+$/g, "");
}

type XrefTable = Map<number, Map<number, number>>;

export class PdfDocument implements ObjectSource {
  private readonly stream: ByteStream;
  private xref: XrefTable = new Map();
  private xrefFreeEntry = new Map<number, Map<number, boolean>>();
  private xrefObjStm = new Map<number, [number, number]>();
  private xrefIndex = 0;
  private readonly resolved = new Map<string, PdfValue | undefined>();
  private readonly knownObjects = new Set<string>();
  trailer = new PdfDict();
  private flattenedPages: PdfDict[] | null = null;

  constructor(data: Uint8Array) {
    this.stream = new ByteStream(data);
    this.read();
    if (this.isEncrypted) this.readEncryption();
  }

  get isEncrypted(): boolean {
    return this.trailer.has("/Encrypt");
  }

  xrefOffsets(): number[] {
    return [...this.xref.values()].flatMap(entries => [...entries.values()]);
  }

  /** `get_object()` on any value: references resolve, `undefined` when the object is missing. */
  resolve = (value: PdfValue | undefined): PdfValue | undefined =>
    value instanceof PdfRef ? this.getObject(value) : value;

  /** A dictionary entry the way pypdf's `dict[key]` returns it: resolved. */
  item(dict: PdfDict, key: string): PdfValue | undefined {
    return this.resolve(dict.get(key));
  }

  streamData(stream: PdfStream): Uint8Array {
    return decodeStreamData(stream, this.resolve);
  }

  private read(): void {
    const stream = this.stream;
    this.basicValidation();
    this.findEofMarker();
    const startxref = this.findStartxrefPos();
    const xrefIssue = this.getXrefIssues(startxref);
    this.readXrefTablesAndTrailers(startxref, xrefIssue);

    if (this.xrefIndex) {
      const location = stream.tell();
      for (const [generation, entries] of this.xref) {
        if (generation === FREE_GENERATION) continue;
        let rebuilt = false;
        for (const id of [...entries.keys()].sort((left, right) => left - right)) {
          stream.seek(entries.get(id)!);
          let pid: number;
          try {
            [pid] = this.readObjectHeader(stream);
          } catch (error) {
            if (!(error instanceof PdfReadError)) throw error;
            this.rebuildXrefTable();
            rebuilt = true;
            break;
          }
          // A non-numeric subsection start fails here, as `id - xref_index` does in pypdf.
          if (Number.isNaN(this.xrefIndex)) throw new PdfReadError("unsupported operand for -");
          if (pid === id - this.xrefIndex) {
            entries.set(pid, entries.get(id)!);
            entries.delete(id);
          }
        }
        if (rebuilt) break;
      }
      stream.seek(location);
    }

    // Remove entries that do not point at an object header.
    const location = stream.tell();
    for (const [generation, entries] of this.xref) {
      if (generation === FREE_GENERATION) continue;
      for (const id of [...entries.keys()]) {
        stream.seek(entries.get(id)!);
        try {
          this.readObjectHeader(stream);
        } catch (error) {
          if (!(error instanceof PdfReadError)) throw error;
          entries.delete(id);
        }
      }
    }
    stream.seek(location);
  }

  private basicValidation(): void {
    const stream = this.stream;
    stream.seek(0);
    const header = stream.read(5);
    if (header.length === 0) throw new PdfReadError("Cannot read an empty file");
    stream.seek(0, 2);
  }

  private findEofMarker(): void {
    const stream = this.stream;
    let line: Uint8Array = new Uint8Array(0);
    let first = true;
    while (!startsWith(line, EOF_MARKER)) {
      if (line.length && first) {
        const stripped = asciiStrip(line);
        if (TRUNCATED_EOF_MARKERS.some(marker => stripped.endsWith(marker))) break;
        first = false;
      }
      line = readPreviousLine(stream);
    }
  }

  private findStartxrefPos(): number {
    const stream = this.stream;
    const line = readPreviousLine(stream);
    let startxref: number;
    try {
      startxref = pyInt(line);
    } catch {
      if (!startsWith(line, STARTXREF)) throw new PdfReadError("startxref not found");
      return pyInt(line.subarray(STARTXREF.length));
    }
    const keyword = readPreviousLine(stream);
    if (!startsWith(keyword, STARTXREF)) startxref = this.findPreviousStartxrefPos();
    return startxref;
  }

  private findPreviousStartxrefPos(): number {
    const stream = this.stream;
    let offset: number | null = null;
    for (let count = 0; count < MAX_STARTXREF_RECOVERY_LINES; count++) {
      if (stream.tell() <= 0) break;
      const line = readPreviousLine(stream);
      if (!startsWith(line, STARTXREF)) {
        try {
          offset = pyInt(line);
        } catch {
          offset = null;
        }
        continue;
      }
      if (line.length > STARTXREF.length) return pyInt(line.subarray(STARTXREF.length));
      if (offset !== null) return offset;
      break;
    }
    throw new PdfReadError("startxref not found");
  }

  private getXrefIssues(startxref: number): number {
    const stream = this.stream;
    if (startxref === 0) return 4;
    stream.seek(startxref - 1);
    let byte = stream.readByte();
    if (byte === 0x6a) byte = stream.readByte();
    // `line not in b"\r\n \t"`: an empty read is "in" every bytes object.
    if (byte !== EOF && ![CR, LF, 0x20, 0x09].includes(byte)) return 1;
    if (ascii(stream.read(4)) !== "xref") {
      let current = 0x20;
      while (current === EOF ? false : isDigitByte(current) || current === 0x20 || current === 0x09) {
        current = stream.readByte();
        if (current === EOF) return 2;
      }
      const word = String.fromCharCode(current) + ascii(stream.read(2));
      if (word.toLowerCase() !== "obj") return 3;
    }
    return 0;
  }

  private readXrefTablesAndTrailers(start: number, issue: number): void {
    const stream = this.stream;
    let xrefIssue = issue;
    this.xref = new Map();
    this.xrefFreeEntry = new Map();
    this.xrefObjStm = new Map();
    this.trailer = new PdfDict();
    const visited = new Set<number>();
    let startxref: number | null = start;
    while (startxref !== null) {
      if (visited.has(startxref)) break;
      visited.add(startxref);
      stream.seek(startxref);
      let byte = stream.readByte();
      // `x in b"\r\n"` is also true for an empty read.
      if (byte === EOF || isLineBreak(byte)) byte = stream.readByte();
      if (byte === 0x78) {
        startxref = this.readXref();
      } else if (xrefIssue) {
        try {
          this.rebuildXrefTable();
          break;
        } catch {
          xrefIssue = 0;
        }
      } else if (byte !== EOF && isDigitByte(byte)) {
        let xrefStream: PdfStream;
        try {
          xrefStream = this.readPdf15XrefStream();
        } catch {
          if (this.trailer.has("/Root")) break;
          throw new PdfReadError("Trailer cannot be read");
        }
        this.processXrefStream(xrefStream);
        const previous = xrefStream.get("/Prev");
        if (previous === undefined) break;
        startxref = this.resolveNumber(previous);
      } else {
        startxref = this.readXrefOtherError(startxref);
      }
    }
  }

  private resolveNumber(value: PdfValue | undefined): number {
    const resolved = this.resolve(value);
    if (typeof resolved !== "number") throw new PdfReadError("expected a number");
    return resolved;
  }

  private processXrefStream(xrefStream: PdfStream): void {
    for (const key of XREF_STREAM_TRAILER_KEYS) {
      if (xrefStream.has(key) && !this.trailer.has(key)) this.trailer.entries.set(key, xrefStream.get(key)!);
    }
    const xrefStm = xrefStream.get("/XRefStm");
    if (xrefStm !== undefined) {
      const position = this.stream.tell();
      this.stream.seek(this.resolveNumber(xrefStm) + 1);
      this.readPdf15XrefStream();
      this.stream.seek(position);
    }
  }

  private readXref(): number | null {
    const stream = this.stream;
    this.readStandardXrefTable();
    if (stream.read(1).length === 0) return null;
    stream.seek(-1, 1);
    readNonWhitespace(stream);
    stream.seek(-1, 1);
    const newTrailer = readObject(stream, this);
    if (!(newTrailer instanceof PdfDict)) throw new PdfReadError("trailer is not a dictionary");
    for (const [key, value] of newTrailer.entries) {
      if (!this.trailer.has(key)) this.trailer.entries.set(key, value);
    }
    const xrefStm = newTrailer.get("/XRefStm");
    if (xrefStm !== undefined) {
      const position = stream.tell();
      stream.seek(this.resolveNumber(xrefStm) + 1);
      try {
        this.readPdf15XrefStream();
      } catch {
        // pypdf warns that some objects may be missing and carries on.
      }
      stream.seek(position);
    }
    const previous = newTrailer.get("/Prev");
    return previous === undefined ? null : this.resolveNumber(previous);
  }

  private readXrefOtherError(startxref: number): number | null {
    const stream = this.stream;
    if (startxref === 0) return null;
    stream.seek(-XREF_LOOKAROUND_BACK, 1);
    const nearby = ascii(stream.read(XREF_LOOKAROUND_LENGTH));
    const xrefLocation = nearby.indexOf("xref");
    if (xrefLocation !== -1) return startxref - (10 - xrefLocation);
    stream.seek(startxref);
    for (let look = 0; look < XREF_STREAM_LOOKAHEAD; look++) {
      const byte = stream.readByte();
      if (byte !== EOF && isDigitByte(byte)) return startxref + look;
    }
    if (this.trailer.has("/Root")) {
      try {
        this.rebuildXrefTable();
        return null;
      } catch {
        throw new PdfReadError("Cannot rebuild xref");
      }
    }
    throw new PdfReadError("Could not find xref table at specified location");
  }

  private generationEntries(table: XrefTable, generation: number): Map<number, number> {
    let entries = table.get(generation);
    if (entries === undefined) {
      entries = new Map();
      table.set(generation, entries);
    }
    return entries;
  }

  private readStandardXrefTable(): void {
    const stream = this.stream;
    if (ascii(stream.read(3)) !== "ref") throw new PdfReadError("xref table read error");
    readNonWhitespace(stream);
    stream.seek(-1, 1);
    let firstTime = true;
    let recoveryCache: Map<number, [number, number]> | null = null;
    for (let subsection = 0; ; subsection++) {
      if (subsection > MAX_XREF_SUBSECTIONS) throw new PdfReadError("too many xref subsections");
      let num = readObject(stream, this);
      if (firstTime && num !== 0) this.xrefIndex = typeof num === "number" ? num : Number.NaN;
      firstTime = false;
      readNonWhitespace(stream);
      stream.seek(-1, 1);
      const sizeStart = stream.tell();
      const size = readObject(stream, this);
      // A real number (pypdf's FloatObject, even "6.0") is not a valid count either.
      const isReal = ascii(stream.data.subarray(sizeStart, stream.tell())).includes(".");
      if (typeof size !== "number" || isReal) {
        this.rebuildXrefTable();
        stream.read(-1);
        return;
      }
      readNonWhitespace(stream);
      stream.seek(-1, 1);
      if (size > 0 && typeof num !== "number") throw new PdfReadError("xref subsection start is not a number");
      for (let count = 0; count < size; count++) {
        let line = stream.read(XREF_ENTRY_LENGTH);
        if (line.length === 0) throw new PdfReadError("Unexpected empty line in Xref table.");
        while (isLineBreak(line[0])) {
          stream.seek(-XREF_ENTRY_LENGTH + 1, 1);
          line = stream.read(XREF_ENTRY_LENGTH);
          if (line.length === 0) throw new PdfReadError("Unexpected empty line in Xref table.");
        }
        const last = line[line.length - 1];
        if (isDigitByte(last) || last === 0x74) stream.seek(-1, 1);
        let offset: number;
        let generation: number;
        let entryType = ascii(line.subarray(17, 18));
        const parts = ascii(line.subarray(0, 16)).split(" ");
        try {
          if (parts.length !== 2) throw new PdfReadError("bad xref entry");
          offset = pyInt(parts[0]);
          generation = pyInt(parts[1]);
        } catch {
          recoveryCache ??= this.loadRecoveryCache(stream.data);
          const found = recoveryCache.get(num as number);
          if (found === undefined) {
            generation = FREE_GENERATION;
            offset = -1;
            entryType = "f";
          } else {
            // pypdf unpacks the cached (start, generation) pair as (generation, offset).
            [generation, offset] = found;
            entryType = "n";
          }
        }
        if (!this.xref.has(generation)) {
          this.xref.set(generation, new Map());
          this.xrefFreeEntry.set(generation, new Map());
        }
        num = num as number;
        if (!this.xref.get(generation)!.has(num)) {
          if (entryType === "n") this.xref.get(generation)!.set(num, offset);
          this.xrefFreeEntry.get(generation)?.set(num, entryType === "f");
          this.xrefFreeEntry.get(FREE_GENERATION)?.set(num, entryType === "f");
        }
        num++;
      }
      readNonWhitespace(stream);
      stream.seek(-1, 1);
      while (stream.read(1)[0] === 0x25) {
        stream.seek(-1, 1);
        skipOverComment(stream);
        readNonWhitespace(stream);
        stream.seek(-1, 1);
      }
      stream.seek(-1, 1);
      const tag = stream.read(7);
      if (ascii(tag) === "trailer") break;
      stream.seek(-7, 1);
    }
  }

  private readPdf15XrefStream(): PdfStream {
    const stream = this.stream;
    stream.seek(-1, 1);
    const [idnum, generation] = this.readObjectHeader(stream);
    const xrefStream = readObject(stream, this);
    if (!(xrefStream instanceof PdfStream)) throw new PdfReadError("xref stream is not a stream");
    const type = this.item(xrefStream, "/Type");
    if (!(type instanceof PdfName) || type.value !== "/XRef") throw new PdfReadError("Unexpected type");
    this.cacheIndirectObject(generation, idnum, xrefStream);
    if (!xrefStream.has("/Size")) throw new PdfReadError("Size missing from XRef stream");
    const indexPairs = this.numbers(this.item(xrefStream, "/Index") ?? [0, this.item(xrefStream, "/Size") ?? 0]);
    const entrySizes = this.numbers(this.item(xrefStream, "/W"));
    if (entrySizes.length < 3) throw new PdfReadError("assertion failed: /W");
    const data = this.streamData(xrefStream);
    const pairs = this.sanitizeIndexPairs(indexPairs, entrySizes, data.length);
    const reader = new ByteStream(data);
    const getEntry = (index: number): number => {
      if (entrySizes[index] > 0) return convertToInt(reader.read(entrySizes[index]), entrySizes[index]);
      return index === 0 ? 1 : 0;
    };
    const usedBefore = (num: number, entryGeneration: number) =>
      (this.xref.get(entryGeneration)?.has(num) ?? false) || this.xrefObjStm.has(num);
    for (let pair = 0; pair + 1 < pairs.length; pair += 2) {
      const start = pairs[pair];
      for (let num = start; num < start + pairs[pair + 1]; num++) {
        const type = getEntry(0);
        if (type === 0) {
          getEntry(1);
          getEntry(2);
        } else if (type === 1) {
          const offset = getEntry(1);
          const entryGeneration = getEntry(2);
          this.generationEntries(this.xref, entryGeneration);
          if (!usedBefore(num, entryGeneration)) this.xref.get(entryGeneration)!.set(num, offset);
        } else if (type === 2) {
          const objectStream = getEntry(1);
          const index = getEntry(2);
          if (!usedBefore(num, 0)) this.xrefObjStm.set(num, [objectStream, index]);
        }
      }
    }
    return xrefStream;
  }

  private numbers(value: PdfValue | undefined): number[] {
    if (!Array.isArray(value)) throw new PdfReadError("expected an array");
    return value.map(item => this.resolveNumber(item));
  }

  private sanitizeIndexPairs(pairs: number[], entrySizes: number[], dataLength: number): number[] {
    const minEntryBytes = entrySizes.slice(0, 3).reduce((sum, size) => sum + Math.trunc(size), 0);
    if (minEntryBytes === 0) return [];
    const maxEntries = Math.floor(dataLength / minEntryBytes) + 1;
    let total = 0;
    return pairs.map((value, index) => {
      let count = Math.trunc(value);
      if (index % 2 === 1) {
        if (total + count > maxEntries) count = Math.max(0, maxEntries - total);
        total += count;
      }
      return count;
    });
  }

  private loadRecoveryCache(data: Uint8Array): Map<number, [number, number]> {
    const cache = new Map<number, [number, number]>();
    for (const [objectNumber, generation, start] of findPdfObjects(data)) {
      if (!cache.has(objectNumber)) cache.set(objectNumber, [start, generation]);
    }
    return cache;
  }

  private rebuildXrefTable(): void {
    const stream = this.stream;
    this.xref = new Map();
    const data = stream.data;
    for (const [objectNumber, generation, start] of findPdfObjects(data)) {
      this.generationEntries(this.xref, generation).set(objectNumber, start);
    }
    const trailers: [number, PdfDict][] = [];
    for (const [, entries] of this.xref) {
      for (const [objectNumber, start] of entries) {
        stream.seek(start);
        try {
          this.readObjectHeader(stream);
          const object = readObject(stream, this);
          if (!(object instanceof PdfDict)) continue;
          const type = this.item(object, "/Type");
          const typeName = type instanceof PdfName ? type.value : "";
          if (typeName === "/XRef") {
            const trailer = new PdfDict();
            for (const key of XREF_STREAM_TRAILER_KEYS) {
              if (object.has(key)) trailer.entries.set(key, object.get(key)!);
            }
            trailers.push([start, trailer]);
            continue;
          }
          if (typeName !== "/ObjStm" || !(object instanceof PdfStream)) continue;
          const objectStream = new ByteStream(this.streamData(object));
          for (;;) {
            const current = ascii(readUntilWhitespace(objectStream));
            if (!/^\d+$/.test(current)) break;
            skipOverWhitespace(objectStream);
            objectStream.seek(-1, 1);
            const innerGeneration = ascii(readUntilWhitespace(objectStream));
            if (!/^\d+$/.test(innerGeneration)) break;
            this.xrefObjStm.set(Number(current), [objectNumber, Number(innerGeneration)]);
          }
        } catch {
          // pypdf skips objects it cannot read while rebuilding.
        }
      }
    }
    for (const position of findPdfTrailers(data)) {
      stream.seek(position);
      const trailer = readObject(stream, this);
      if (!(trailer instanceof PdfDict)) throw new PdfReadError("trailer is not a dictionary");
      trailers.push([position, trailer]);
    }
    trailers.sort((left, right) => left[0] - right[0]);
    for (const [, trailer] of trailers) {
      for (const [key, value] of trailer.entries) this.trailer.entries.set(key, value);
    }
  }

  private readObjectHeader(stream: ByteStream): [number, number] {
    skipOverComment(stream);
    skipOverWhitespace(stream);
    stream.seek(-1, 1);
    const idnum = readUntilWhitespace(stream);
    skipOverWhitespace(stream);
    stream.seek(-1, 1);
    const generation = readUntilWhitespace(stream);
    skipOverWhitespace(stream);
    stream.seek(-1, 1);
    stream.read(3);
    readNonWhitespace(stream);
    stream.seek(-1, 1);
    return [pyInt(idnum), pyInt(generation)];
  }

  private cacheIndirectObject(generation: number, idnum: number, object: PdfValue | undefined): void {
    this.resolved.set(`${generation} ${idnum}`, object);
  }

  getObject(ref: PdfRef): PdfValue | undefined {
    const key = `${ref.gen} ${ref.num}`;
    const cached = this.resolved.get(key);
    if (cached !== undefined) return cached;
    let value: PdfValue | undefined;
    const stream = this.stream;
    if (ref.gen === 0 && this.xrefObjStm.has(ref.num)) {
      return this.getObjectFromStream(ref);
    } else if (this.xref.get(ref.gen)?.has(ref.num)) {
      if (this.xrefFreeEntry.get(ref.gen)?.get(ref.num)) return null;
      stream.seek(this.xref.get(ref.gen)!.get(ref.num)!);
      try {
        const [idnum, generation] = this.readObjectHeader(stream);
        if (idnum !== ref.num || generation !== ref.gen) throw new PdfReadError("Not matching, we parse the file for it");
      } catch {
        // Offsets can be off; pypdf searches the file for the header instead.
        const found = this.searchObject(ref);
        if (found !== null) {
          this.xref.get(ref.gen)!.set(ref.num, found.start);
          stream.seek(found.start);
          this.readObjectHeader(stream);
        }
      }
      if (this.knownObjects.has(key)) throw new PdfReadError("Detected loop with self reference");
      this.knownObjects.add(key);
      try {
        value = readObject(stream, this);
      } finally {
        this.knownObjects.delete(key);
      }
    } else {
      const found = this.searchObject(ref);
      if (found !== null) {
        this.generationEntries(this.xref, ref.gen).set(ref.num, found.start);
        stream.seek(found.end + 1);
        skipOverWhitespace(stream);
        stream.seek(-1, 1);
        value = readObject(stream, this);
      }
    }
    this.cacheIndirectObject(ref.gen, ref.num, value);
    return value;
  }

  /** `re.search(rb"\s{num}\s+{gen}\s+obj", buffer)`, as pypdf repairs a bad offset. */
  private searchObject(ref: PdfRef): { start: number; end: number } | null {
    const text = ascii(this.stream.data);
    const match = new RegExp(`[ \\t\\n\\r\\f\\v]${ref.num}[ \\t\\n\\r\\f\\v]+${ref.gen}[ \\t\\n\\r\\f\\v]+obj`).exec(text);
    return match === null ? null : { start: match.index + 1, end: match.index + match[0].length };
  }

  private getObjectFromStream(ref: PdfRef): PdfValue | undefined {
    const [streamNumber] = this.xrefObjStm.get(ref.num)!;
    const objectStream = this.getObject(new PdfRef(streamNumber, 0));
    if (!(objectStream instanceof PdfStream)) throw new PdfReadError("object stream is not a stream");
    const type = this.item(objectStream, "/Type");
    if (!(type instanceof PdfName) || type.value !== "/ObjStm") throw new PdfReadError("assertion failed: /ObjStm");
    const data = new ByteStream(this.streamData(objectStream));
    let count = Math.trunc(this.resolveNumber(objectStream.get("/N")));
    const firstOffset = Math.trunc(this.resolveNumber(objectStream.get("/First")));
    count = Math.min(count, Math.floor(data.length / 3));
    const index: [number, number][] = [];
    const readInteger = () => {
      readNonWhitespace(data);
      data.seek(-1, 1);
      return readNumber(data);
    };
    for (let entry = 0; entry < count; entry++) {
      const objectNumber = readInteger();
      const offset = readInteger();
      readNonWhitespace(data);
      data.seek(-1, 1);
      index.push([Math.trunc(objectNumber), Math.trunc(offset)]);
    }
    let target: PdfValue | undefined = null;
    for (const [objectNumber, offset] of index) {
      const cached = this.resolved.get(`0 ${objectNumber}`);
      if (cached !== undefined) {
        if (objectNumber === ref.num) target = cached;
        continue;
      }
      data.seek(firstOffset + offset);
      readNonWhitespace(data);
      data.seek(-1, 1);
      let object: PdfValue;
      try {
        object = readObject(data, this);
      } catch (error) {
        // pypdf tolerates a truncated member as null; other errors propagate.
        if (!(error instanceof PdfStreamError)) throw error;
        object = null;
      }
      if (this.xrefObjStm.get(objectNumber)?.[0] === streamNumber) this.cacheIndirectObject(0, objectNumber, object);
      if (objectNumber === ref.num) target = object;
    }
    return target;
  }

  /** `root_object`: the trailer's catalog, or the first `/Catalog` object found by number. */
  rootObject(): PdfDict {
    const raw = this.trailer.get("/Root");
    const root = this.resolve(raw);
    const isNullOrNone = raw === undefined || root === undefined || root === null;
    let validated: PdfDict | null = null;
    if (!isNullOrNone) {
      if (!(root instanceof PdfDict)) throw new PdfReadError("Root is not a dictionary");
      const type = this.item(root, "/Type");
      if (type instanceof PdfName && type.value === "/Catalog") validated = root;
    }
    if (validated === null) {
      const size = this.resolve(this.trailer.get("/Size")) ?? 0;
      if (typeof size !== "number") throw new PdfReadError("invalid /Size");
      for (let number = 1; number <= size; number++) {
        let object: PdfValue | undefined;
        try {
          object = this.getObject(new PdfRef(number, 0));
        } catch {
          object = undefined;
        }
        if (object instanceof PdfDict) {
          const type = this.item(object, "/Type");
          if (type instanceof PdfName && type.value === "/Catalog") {
            validated = object;
            break;
          }
        }
      }
    }
    if (validated === null) {
      if (!isNullOrNone && root instanceof PdfDict && root.has("/Pages")) return root;
      throw new PdfReadError("Cannot find Root object in pdf");
    }
    return validated;
  }

  /** The flattened page list: inheritable attributes copied into each page. */
  get pages(): PdfDict[] {
    if (this.flattenedPages === null) {
      const pages = this.resolve(this.rootObject().get("/Pages"));
      if (pages === undefined || pages === null) throw new PdfReadError("catalog has no /Pages");
      if (!(pages instanceof PdfDict)) throw new PdfReadError("Invalid object in /Pages");
      this.flattenedPages = [];
      this.flatten(pages, new Map(), null, new Set());
    }
    return this.flattenedPages;
  }

  private flatten(node: PdfDict, inherit: Map<string, PdfValue>, reference: PdfRef | null, visited: Set<PdfDict>): void {
    let type: string;
    if (node.has("/Type")) {
      const value = this.item(node, "/Type");
      type = value instanceof PdfName ? value.value : "";
    } else {
      type = node.has("/Kids") ? "/Pages" : "/Page";
    }
    if (type === "/Pages") {
      for (const attribute of INHERITABLE_PAGE_ATTRIBUTES) {
        if (node.has(attribute)) inherit.set(attribute, this.item(node, attribute) ?? null);
      }
      let kids = this.item(node, "/Kids") ?? [];
      if (kids === null) kids = [];
      if (!Array.isArray(kids)) throw new PdfReadError("Expected /Kids to be an array");
      for (const kid of kids) {
        if (kid instanceof PdfRef && reference !== null && kid.num === reference.num && kid.gen === reference.gen) {
          throw new PdfReadError("Detected cyclic page references.");
        }
        const object = this.resolve(kid);
        // A damaged file may hold an invalid child: pypdf skips falsy ones.
        if (!isTruthy(object)) continue;
        if (!(object instanceof PdfDict)) throw new PdfReadError("invalid page tree node");
        if (visited.has(object)) throw new PdfReadError("Detected cyclic page references.");
        visited.add(object);
        try {
          this.flatten(object, new Map(inherit), kid instanceof PdfRef ? kid : null, visited);
        } finally {
          visited.delete(object);
        }
      }
    } else if (type === "/Page") {
      const page = new PdfDict();
      for (const [key, value] of node.entries) page.entries.set(key, value);
      for (const [key, value] of inherit) {
        if (!page.has(key)) page.entries.set(key, value);
      }
      this.flattenedPages!.push(page);
    }
  }

  /** pypdf's `Encryption.read` checks plus its empty-password attempt, which fail on what it cannot handle. */
  private readEncryption(): void {
    const id = this.item(this.trailer, "/ID");
    if (id !== undefined && id !== null && !(Array.isArray(id) && id.length === 0)) {
      const first = Array.isArray(id) ? this.resolve(id[0]) : undefined;
      if (!(first instanceof PdfString)) throw new PdfReadError("invalid /ID");
    }
    const entry = this.item(this.trailer, "/Encrypt");
    if (!(entry instanceof PdfDict)) throw new PdfReadError("invalid /Encrypt");
    const name = (key: string) => {
      const value = this.item(entry, key);
      return value instanceof PdfName ? value.value : value;
    };
    if (name("/Filter") !== "/Standard") throw new PdfReadError("only Standard PDF encryption handler is available");
    if (entry.has("/SubFilter")) throw new PdfReadError("/SubFilter NOT supported");
    const version = this.item(entry, "/V") ?? 0;
    if (typeof version !== "number" || !SUPPORTED_ENCRYPTION_VERSIONS.has(version)) throw new PdfReadError("Encryption V NOT supported");
    if (version >= ENCRYPTION_V4) {
      const filters = this.item(entry, "/CF");
      if (!(filters instanceof PdfDict)) throw new PdfReadError("missing /CF");
      const method = (key: string, fallback: string) => {
        const filterName = name(key) ?? fallback;
        if (filterName === "/Identity") return filterName;
        const filter = typeof filterName === "string" ? this.item(filters, filterName) : undefined;
        if (!(filter instanceof PdfDict)) throw new PdfReadError("missing crypt filter");
        const cfm = this.item(filter, "/CFM");
        return cfm instanceof PdfName ? cfm.value : cfm;
      };
      const stmFilter = name("/StmF") ?? "/Identity";
      for (const used of [method("/StmF", "/Identity"), method("/StrF", "/Identity"), method("/EFF", String(stmFilter))]) {
        if (typeof used !== "string" || !ALLOWED_CRYPT_METHODS.has(used)) throw new PdfReadError("crypt method NOT supported");
      }
    }
    if (!entry.has("/R") || !entry.has("/P")) throw new PdfReadError("missing /R or /P");
    const metadata = this.item(entry, "/EncryptMetadata");
    if (metadata !== undefined && typeof metadata !== "boolean") throw new PdfReadError("invalid /EncryptMetadata");
    for (const key of ["/O", "/U"]) {
      if (!(this.item(entry, key) instanceof PdfString)) throw new PdfReadError(`invalid ${key}`);
    }
    for (const key of ["/OE", "/UE", "/Perms"]) {
      if (entry.has(key) && !(this.item(entry, key) instanceof PdfString)) throw new PdfReadError(`invalid ${key}`);
    }
  }
}

/** `struct.unpack(">Q")` of the bytes, left-padded to eight. */
function convertToInt(data: Uint8Array, size: number): number {
  if (size > MAX_INTEGER_BYTES) throw new PdfReadError("Invalid size in convert_to_int");
  let value = 0;
  for (const byte of data.subarray(Math.max(data.length - MAX_INTEGER_BYTES, 0))) value = value * 256 + byte;
  return value;
}

/** `_find_pdf_objects`: every `N G obj` header, as (number, generation, start offset). */
function* findPdfObjects(data: Uint8Array): Generator<[number, number, number]> {
  let index = 0;
  for (;;) {
    index = indexOfBytes(data, " obj", index);
    if (index === -1) return;
    let before = index - 1;
    while (before >= 0 && isPdfWhitespace(data[before])) before--;
    const generationEnd = before + 1;
    while (before >= 0 && isDigitByte(data[before])) before--;
    const generationStart = before + 1;
    while (before >= 0 && isPdfWhitespace(data[before])) before--;
    const objectEnd = before + 1;
    while (before >= 0 && isDigitByte(data[before])) before--;
    const objectStart = before + 1;
    if (objectStart < objectEnd && generationStart < generationEnd) {
      yield [Number(ascii(data.subarray(objectStart, objectEnd))), Number(ascii(data.subarray(generationStart, generationEnd))), objectStart];
    }
    index += 4;
  }
}

/** `_find_pdf_trailers`: the offset of each `trailer` keyword's dictionary. */
function* findPdfTrailers(data: Uint8Array): Generator<number> {
  let index = 0;
  for (;;) {
    index = indexOfBytes(data, "trailer", index);
    if (index === -1) return;
    let after = index + 7;
    while (after < data.length && isPdfWhitespace(data[after])) after++;
    if (after + 1 < data.length && data[after] === 0x3c && data[after + 1] === 0x3c) yield after;
    index += 7;
  }
}
