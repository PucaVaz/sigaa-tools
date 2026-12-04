#!/usr/bin/env node
import { parseArgs } from "node:util";
import { SqliteDeadlineReader } from "../../../packages/storage-sqlite/src/deadlines.js";
import { listDeadlines } from "../../../packages/core/src/features/deadlines.js";

function main(): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({allowPositionals:true,strict:true,options:{db:{type:"string"},class:{type:"string"},json:{type:"boolean"} }});
    if (parsed.positionals.length !== 1 || parsed.positionals[0] !== "deadlines") throw new Error();
  } catch {
    console.error("Usage: sigaa-ts [--db PATH] deadlines [--class VALUE] [--json]");
    return 2;
  }
  const institution = process.env.SIGAA_INSTITUTION || "ufpb";
  if (!["ufpb","ufg"].includes(institution)) {
    console.error("Institution does not support portal queries");
    return 1;
  }
  const path = parsed.values.db || process.env.SIGAA_DB;
  if (typeof path !== "string" || !path || path === ":memory:") {
    console.error("Explicit existing database path required");
    return 1;
  }
  try {
    const reader=new SqliteDeadlineReader(path);
    try {
      const code=parsed.values.class;
      const rows=listDeadlines(reader,typeof code==="string"?code:undefined);
      if (parsed.values.json) console.log(JSON.stringify(rows,null,2));
      else {
        if (!rows.length) console.log("no deadlines in store — run `sigaa sync` first");
        for (const row of rows) console.log(`  [${row.date}] (${row.kind}) ${row.title}  ${row.detail||""}`);
      }
      return 0;
    } finally {reader.close();}
  } catch {
    console.error("Unable to read cached deadlines");
    return 1;
  }
}
process.exitCode=main();
