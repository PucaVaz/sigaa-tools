import type { Deadline } from "../domain/deadline.js";
export interface DeadlineReader {
  list(classCode?: string | null): Deadline[];
}
