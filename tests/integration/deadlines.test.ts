import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function fixture() {
  const dir=mkdtempSync(join(tmpdir(),"sigaa-ts-process-"));
  const path=join(dir,"test.db");
  const db=new DatabaseSync(path);
  db.exec("CREATE TABLE turma(id_turma TEXT, code TEXT); CREATE TABLE deadline(id TEXT,id_turma TEXT,kind TEXT,title TEXT,date TEXT,detail TEXT); INSERT INTO turma VALUES ('1','C1'); INSERT INTO deadline VALUES ('a','1','task','Title','2026-01-01',NULL);");
  db.close();
  return {dir,path,env:{PATH:process.env.PATH??"",HOME:dir,SIGAA_DB:path,SIGAA_INSTITUTION:"ufpb"}};
}
const expected={id:"a",id_turma:"1",kind:"task",title:"Title",date:"2026-01-01",detail:null};
const cli=resolve("dist/apps/cli/src/main.js");
const mcp=resolve("dist/apps/mcp-local/src/main.js");

test("CLI cached deadlines JSON, filter, error and capability",()=>{
  const f=fixture();
  try {
    const before=readFileSync(f.path);
    const run=(args:string[],env=f.env)=>spawnSync(process.execPath,[cli,...args],{env,encoding:"utf8"});
    const result=run(["deadlines","--class","C1","--json"]);
    assert.equal(result.status,0,result.stderr); assert.deepEqual(JSON.parse(result.stdout),[expected]);
    assert.equal(run(["deadlines","--bad"]).status,2);
    assert.equal(run(["--db",join(f.dir,"missing.db"),"deadlines"]).status,1);
    assert.equal(run(["deadlines"],{...f.env,SIGAA_INSTITUTION:"ufcg"}).status,1);
    assert.deepEqual(readFileSync(f.path),before);
  } finally {rmSync(f.dir,{recursive:true,force:true});}
});

test("real MCP stdio exposes only verified tool and local list wire contract",async()=>{
  const f=fixture();
  const client=new Client({name:"test",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[mcp],env:f.env,stderr:"pipe"});
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools.map(t=>t.name),["sigaa_list_deadlines","sigaa_list_news","sigaa_list_materials"]);
    const {id_turma,...rest}=expected;
    for (const args of [{},{class_code:null},{class_code:"C1"}]) {
      const response=await client.callTool({name:"sigaa_list_deadlines",arguments:args});
      assert.equal(response.isError,false);
      assert.deepEqual(response.structuredContent,{result:[{...rest,class_id:id_turma}]});
      assert.ok(Array.isArray(response.content));
      assert.equal(response.content.length,1);
      const block=response.content[0];
      assert.equal(block.type,"text");
      assert.deepEqual(JSON.parse(String(block.text)),{...rest,class_id:id_turma});
    }
    const rejected=await client.callTool({name:"sigaa_list_deadlines",arguments:{class_code:42}});
    assert.equal(rejected.isError,true);
    const hosted=spawnSync(process.execPath,[mcp],{env:{...f.env,SIGAA_MODE:"hosted"},encoding:"utf8",timeout:2000});
    assert.equal(hosted.status,1);
  } finally {await client.close();rmSync(f.dir,{recursive:true,force:true});}
});
