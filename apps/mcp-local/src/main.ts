#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SqliteDeadlineReader } from "../../../packages/storage-sqlite/src/deadlines.js";
import { registerDeadlines } from "../../../packages/mcp/src/deadlines.js";

import {SqliteCachedReader} from "../../../packages/storage-sqlite/src/cached.js";
import {registerCached} from "../../../packages/mcp/src/cached.js";

async function main() {
  const mode=(process.env.SIGAA_MODE||"local").trim().toLowerCase();
  const institution=process.env.SIGAA_INSTITUTION||"ufpb";
  const path=process.env.SIGAA_DB;
  if (mode!=="local" || !["ufpb","ufg"].includes(institution) || !path || path===":memory:") throw new Error();
  const reader=new SqliteDeadlineReader(path);
  const server=new McpServer({name:"sigaa-tools-ts-review",version:"0.0.0"});
  registerDeadlines(server,reader);
  const cached=new SqliteCachedReader(path);
  registerCached(server,cached);
  server.server.onclose=()=>{reader.close();cached.close();};
  await server.connect(new StdioServerTransport());
}
main().catch(()=>{console.error("Unable to start local cached deadline server");process.exitCode=1;});
