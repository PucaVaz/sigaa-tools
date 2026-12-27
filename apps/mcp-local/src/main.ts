#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerSigaaTools } from "../../../packages/mcp/src/live-tools.js";
import { nodeMcpContext } from "../../../packages/mcp/src/node-context.js";
import { defaultMode } from "../../../packages/credentials/src/settings.js";

const SERVER_VERSION = "0.0.0";

async function main(): Promise<void> {
  const env = process.env;
  // An unrecognized mode refuses to start, so a typo never exposes the full
  // local surface. Hosted mode withholds the disk-writing download tools.
  const mode = defaultMode(env);
  const context = nodeMcpContext(env, process.platform);
  const server = new McpServer({ name: `sigaa-${context.institution()}`, version: SERVER_VERSION });
  registerSigaaTools(server, context, mode);
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(`sigaa-mcp: ${(error as Error).message}`);
  process.exitCode = 1;
});
