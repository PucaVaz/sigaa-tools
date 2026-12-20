import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";
import type {CachedReader} from "../../core/src/ports/cached.js";
import {listNews,listMaterials} from "../../core/src/features/cached.js";
const opt=z.string().nullable().optional();
const nullable=z.string().nullable();
function result(rows:Record<string,unknown>[]){return {content:rows.map(r=>({type:"text" as const,text:JSON.stringify(r,null,2)})),structuredContent:{result:rows},isError:false};}
function failure(){return {content:[{type:"text" as const,text:"Unable to read cached data"}],isError:true};}
export function registerCached(server:McpServer,reader:CachedReader){
 server.registerTool("sigaa_list_news",{inputSchema:z.object({class_code:opt,unread_only:z.boolean().optional(),since:opt}).strict(),outputSchema:{result:z.array(z.object({id:z.string(),class_id:nullable,date:nullable,title:nullable}))}},async({class_code,unread_only,since})=>{
  try{return result(listNews(reader,class_code,unread_only,since).map(({id,id_turma,date,title})=>({id,class_id:id_turma,date,title})));}catch{return failure();}
 });
 server.registerTool("sigaa_list_materials",{inputSchema:z.object({class_code:opt,kind:opt}).strict(),outputSchema:{result:z.array(z.object({id:z.string(),class_id:nullable,topic:nullable,title:nullable,kind:nullable,url:nullable}))}},async({class_code,kind})=>{
  try{return result(listMaterials(reader,class_code,kind).map(({id,id_turma,topic,title,kind,url})=>({id,class_id:id_turma,topic,title,kind,url})));}catch{return failure();}
 });
}
