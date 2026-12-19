import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DeadlineReader } from "../../core/src/ports/deadlines.js";
import { listDeadlines } from "../../core/src/features/deadlines.js";
export function registerDeadlines(server: McpServer, reader: DeadlineReader) {
  const row=z.object({id:z.string(),class_id:z.string().nullable(),kind:z.string().nullable(),title:z.string().nullable(),date:z.string().nullable(),detail:z.string().nullable()});
  server.registerTool("sigaa_list_deadlines",{
    description:"List assessment/task deadlines from the store, optionally filtered by class.",
    inputSchema:z.object({class_code:z.string().nullable().optional()}).strict(),
    outputSchema:{result:z.array(row)}
  },async ({class_code})=>{
    try {
      const result=listDeadlines(reader,class_code).map(({id,id_turma,kind,title,date,detail})=>({id,class_id:id_turma,kind,title,date,detail}));
      return {content:result.map(item=>({type:"text" as const,text:JSON.stringify(item,null,2)})),structuredContent:{result},isError:false};
    } catch {
      return {content:[{type:"text" as const,text:"Unable to read cached deadlines"}],isError:true};
    }
  });
}
