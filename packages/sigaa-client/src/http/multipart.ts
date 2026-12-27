/**
 * `multipart/form-data` bodies for file uploads (TS-only; the Python reference
 * never uploads).
 *
 * Field values and the file name are encoded in the institution's form charset,
 * as a browser does for a page served in that charset; text the charset cannot
 * represent is refused before any request. A name that a Content-Disposition
 * header cannot carry verbatim (quotes, backslashes, control characters) is
 * refused rather than escaped, because servers disagree on how to unescape it.
 */
import { randomBytes } from "node:crypto";

import { pyRepr, ValueError } from "../python.js";
import { encodeText } from "./charset.js";
import { refusingUnstorableText } from "./session.js";

export interface MultipartFile {
  readonly field: string;
  readonly filename: string;
  readonly content: Buffer;
  readonly contentType: string;
}

export interface MultipartBody {
  readonly body: Buffer;
  /** The request's Content-Type, boundary included. */
  readonly contentType: string;
}

const BOUNDARY_PREFIX = "----sigaa-tools-";
const BOUNDARY_RANDOM_BYTES = 18;
const CRLF = "\r\n";
// Characters a quoted Content-Disposition parameter cannot carry verbatim.
const HEADER_UNSAFE_RE = /["\\\p{Cc}]/u;

function newBoundary(): string {
  return BOUNDARY_PREFIX + randomBytes(BOUNDARY_RANDOM_BYTES).toString("hex");
}

function headerSafe(text: string, what: string): string {
  if (!text || HEADER_UNSAFE_RE.test(text)) {
    throw new ValueError(`${what} ${pyRepr(text)} cannot be sent: rename it without quotes, backslashes or control characters`);
  }
  return text;
}

/** Encode text fields (in order) followed by one file part. */
export function encodeMultipart(
  fields: ReadonlyArray<readonly [string, string]>,
  file: MultipartFile,
  charset: string,
  boundary: string = newBoundary(),
): MultipartBody {
  const parts: Buffer[] = [];
  const text = (value: string) => parts.push(refusingUnstorableText(charset, () => encodeText(value, charset)));
  for (const [name, value] of fields) {
    text(`--${boundary}${CRLF}Content-Disposition: form-data; name="${headerSafe(name, "field name")}"${CRLF}${CRLF}`);
    text(value);
    text(CRLF);
  }
  text(`--${boundary}${CRLF}Content-Disposition: form-data; name="${headerSafe(file.field, "field name")}"; `
    + `filename="${headerSafe(file.filename, "file name")}"${CRLF}Content-Type: ${headerSafe(file.contentType, "content type")}${CRLF}${CRLF}`);
  parts.push(file.content);
  text(`${CRLF}--${boundary}--${CRLF}`);
  const body = Buffer.concat(parts);
  const delimiter = Buffer.from(`--${boundary}`, "latin1");
  if (file.content.includes(delimiter) || fields.some(([, value]) => value.includes(`--${boundary}`))) {
    throw new ValueError("multipart boundary occurs in the content; retry with another boundary");
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}
