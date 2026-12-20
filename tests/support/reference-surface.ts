/**
 * Present exactly the Python reference's CLI and MCP surface (tests only).
 *
 * Load with `node --import ./dist/tests/support/reference-surface.js ...`.
 * The TypeScript build adds commands and tools the reference lacks (see
 * docs/migration/compatibility.md, "TS-only"); parity runs hide them so help
 * text, usage errors and tools/list are still compared byte for byte.
 */
import { TS_ONLY_COMMANDS } from "../../apps/cli/src/ts-only-commands.js";
import { TS_ONLY_TOOL_ORDER } from "../../packages/mcp/src/ts-only-tools.js";

TS_ONLY_COMMANDS.length = 0;
TS_ONLY_TOOL_ORDER.length = 0;
