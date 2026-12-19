#!/usr/bin/env node
import { parseArgs } from "node:util";
import { SqliteDeadlineReader } from "../../../packages/storage-sqlite/src/deadlines.js";
import { listDeadlines } from "../../../packages/core/src/features/deadlines.js";

import {SqliteCachedReader} from "../../../packages/storage-sqlite/src/cached.js";
import {listNews,listMaterials} from "../../../packages/core/src/features/cached.js";

function main(): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({allowPositionals:true,strict:true,options:{db:{type:"string"},class:{type:"string"},json:{type:"boolean"},unread:{type:"boolean"},kind:{type:"string"} }});
    if (parsed.positionals.length !== 1 || !["deadlines","news","materials"].includes(parsed.positionals[0])) throw new Error();
    const command=parsed.positionals[0];
    if ((parsed.values.unread && command!=="news") || (parsed.values.kind!==undefined && (command!=="materials" || !["file","link"].includes(String(parsed.values.kind))))) throw new Error();
  } catch {
    console.error("Usage: sigaa-ts [--db PATH] {deadlines|news|materials} [--class VALUE] [--json]");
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
    const command=parsed.positionals[0];
    if(command!=="deadlines"){
      const reader=new SqliteCachedReader(path);
      try{
        const code=typeof parsed.values.class==="string"?parsed.values.class:undefined;
        if(command==="news"){
          const rows=listNews(reader,code,Boolean(parsed.values.unread));
          if(parsed.values.json) console.log(JSON.stringify(rows,null,2));
          else if(!rows.length) console.log("no news in store — run `sigaa sync` first");
          else for(const row of rows) console.log(`  [${row.date}] ${row.title}`);
        } else {
          const rows=listMaterials(reader,code,typeof parsed.values.kind==="string"?parsed.values.kind:undefined);
          if(parsed.values.json) console.log(JSON.stringify(rows,null,2));
          else if(!rows.length) console.log("no materials in store — run `sigaa sync` first");
          else for(const row of rows){console.log(`  [${row.kind==="file"?"file":"link"}] ${row.id.padStart(10)}  ${row.title}`);if(row.url) console.log(`             ${row.url}`);}
        }
        return 0;
      }finally{reader.close();}
    }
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
    console.error("Unable to read cached data");
    return 1;
  }
}
process.exitCode=main();
