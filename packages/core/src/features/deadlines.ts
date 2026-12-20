import type { DeadlineReader } from "../ports/deadlines.js";
export function listDeadlines(reader: DeadlineReader, classCode?: string|null) {
  return reader.list(classCode);
}
