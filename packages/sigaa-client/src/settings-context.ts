import { homedir } from "node:os";
import { selectKeyring } from "../../credentials/src/keyring.js";
import type { Env } from "../../credentials/src/keyring.js";
import type { ConfigContext } from "../../credentials/src/settings.js";
import { getInstitution } from "./institutions/registry.js";

/**
 * The process environment, OS keyring and institution registry that
 * `sigaa.config.Settings()` reads, for the CLI and MCP server.
 *
 * Keyring read failures are reported on stderr, as Python's logging does with
 * no handler configured.
 */
export function nodeConfigContext(env: Env = process.env, platform: string = process.platform): ConfigContext {
  return {
    env,
    platform,
    keyring: selectKeyring({ env, platform }),
    institutions: key => getInstitution(key).profile,
    home: homedir(),
    warn: text => process.stderr.write(`${text}\n`),
  };
}
