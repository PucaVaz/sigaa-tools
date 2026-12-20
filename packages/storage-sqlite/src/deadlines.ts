import { DatabaseSync } from "node:sqlite";
import type { DeadlineReader } from "../../core/src/ports/deadlines.js";
import type { Deadline } from "../../core/src/domain/deadline.js";

export class SqliteDeadlineReader implements DeadlineReader {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path, {readOnly: true});
  }
  list(classCode?: string|null): Deadline[] {
    const id = classCode
      ? this.db.prepare("SELECT id_turma FROM turma WHERE id_turma = ? OR code = ? LIMIT 1").get(classCode,classCode)?.id_turma ?? classCode
      : null;
    const columns = "id,id_turma,kind,title,date,detail";
    const rows = id
      ? this.db.prepare(`SELECT ${columns} FROM deadline WHERE id_turma = ? ORDER BY date`).all(id)
      : this.db.prepare(`SELECT ${columns} FROM deadline ORDER BY date`).all();
    return rows.map(row => ({...row}) as unknown as Deadline);
  }
  close(): void { this.db.close(); }
}
