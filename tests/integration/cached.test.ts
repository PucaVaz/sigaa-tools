import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

test("cached news and materials use reference filters and local result fields",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"sigaa-cached-"));
 const path=join(dir,"test.db");
 const db=new DatabaseSync(path);
 db.exec(`CREATE TABLE turma(id_turma TEXT,code TEXT);
 INSERT INTO turma VALUES ('1','C1'),('2','C2');
 CREATE TABLE news(id TEXT,id_turma TEXT,date TEXT,title TEXT,body TEXT,is_new INTEGER);
 INSERT INTO news VALUES ('n1','1','2026-01-01','First','Body',1),('n2','1','2026-02-01','Second',NULL,0),('n3','2','2026-03-01','Other',NULL,1);
 CREATE TABLE material(id TEXT,id_turma TEXT,topic TEXT,title TEXT,kind TEXT,url TEXT,is_new INTEGER,fetched_at TEXT);
 INSERT INTO material VALUES ('m1','1','Topic','File','file',NULL,1,'2026-01-01'),('m2','1','Topic','Link','link','https://example.invalid',0,'2026-02-01');`);
 db.close();
 const env={PATH:process.env.PATH??"",HOME:dir,SIGAA_DB:path,SIGAA_INSTITUTION:"ufpb"};
 const client=new Client({name:"cached-test",version:"1"});
 try{
   const run=(...args:string[])=>{const r=spawnSync(process.execPath,[resolve("dist/apps/cli/src/main.js"),...args],{env,encoding:"utf8"});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
   assert.deepEqual(run("news","--class","C1","--unread","--json"),[{id:"n1",id_turma:"1",date:"2026-01-01",title:"First",body:"Body"}]);
   assert.deepEqual(run("materials","--class","1","--kind","file","--json"),[{id:"m1",id_turma:"1",topic:"Topic",title:"File",kind:"file",url:null}]);
   await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve("dist/apps/mcp-local/src/main.js")],env,stderr:"pipe"}));
   const n=await client.callTool({name:"sigaa_list_news",arguments:{class_code:"C1",since:"2026-02-01"}});
   assert.deepEqual(n.structuredContent,{result:[{id:"n2",class_id:"1",date:"2026-02-01",title:"Second"}]});
   const m=await client.callTool({name:"sigaa_list_materials",arguments:{class_code:"C1",kind:"link"}});
   assert.deepEqual(m.structuredContent,{result:[{id:"m2",class_id:"1",topic:"Topic",title:"Link",kind:"link",url:"https://example.invalid"}]});
 }finally{await client.close();rmSync(dir,{recursive:true,force:true});}
});
