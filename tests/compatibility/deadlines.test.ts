import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteDeadlineReader } from "../../packages/storage-sqlite/src/deadlines.js";

test("cached deadlines preserve reference filtering, ordering and null fields without writing", () => {
  const dir = mkdtempSync(join(tmpdir(),"sigaa-ts-"));
  try {
    const path = join(dir,"test.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE turma(id_turma TEXT PRIMARY KEY, code TEXT); CREATE TABLE deadline(id TEXT PRIMARY KEY,id_turma TEXT,kind TEXT,title TEXT,date TEXT,detail TEXT); INSERT INTO turma VALUES ('1','C1'),('2','C2'); INSERT INTO deadline VALUES ('b','2','task','Later','2026-02-01',NULL),('a','1','task','Earlier','2026-01-01','detail');");
    db.close();
    const before = readFileSync(path);
    const reader = new SqliteDeadlineReader(path);
    try {
      assert.deepEqual(reader.list(), [
        {id:"a",id_turma:"1",kind:"task",title:"Earlier",date:"2026-01-01",detail:"detail"},
        {id:"b",id_turma:"2",kind:"task",title:"Later",date:"2026-02-01",detail:null}
      ]);
      assert.deepEqual(reader.list("C1"),reader.list("1"));
      assert.equal(reader.list("C1").length,1);
      assert.deepEqual(reader.list(""),reader.list(null));
      assert.deepEqual(reader.list("missing"),[]);
      assert.deepEqual(reader.list("' OR 1=1 --"),[]);
    } finally { reader.close(); }
    assert.deepEqual(readFileSync(path),before);
    assert.throws(()=>new SqliteDeadlineReader(join(dir,"missing.db")));
    assert.equal(existsSync(join(dir,"missing.db")),false);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
