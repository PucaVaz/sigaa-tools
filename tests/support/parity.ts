import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REFERENCE_SURFACE = ["--import", resolve("dist/tests/support/reference-surface.js")];

/** Tool names the TypeScript server advertises, in order; the reference's surface unless `full`. */
export async function listTools(
  env: Record<string, string>, options: { full?: boolean } = {},
): Promise<{ name: string; description?: string; inputSchema: unknown }[]> {
  const client = new Client({ name: "parity", version: "1" });
  const surface = options.full ? [] : REFERENCE_SURFACE;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [...surface, resolve("dist/apps/mcp-local/src/main.js")], env, stderr: "pipe",
  }));
  try {
    return (await client.listTools()).tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  } finally {
    await client.close();
  }
}
