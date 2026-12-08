/**
 * Placeholder for `parse_cra_pdf` (sigaa/parsers/transcript.py) until the PDF
 * half of parsers/transcript.ts lands; the client calls it through here so the
 * swap is a one-line change. Every transcript is reported unreadable, with the
 * reference's static message, so no transcript text can leak.
 */
import { TranscriptParseError } from "./parsers/transcript.js";

export function parseCraPdf(_content: Buffer): string {
  throw new TranscriptParseError("transcript PDF could not be read");
}
