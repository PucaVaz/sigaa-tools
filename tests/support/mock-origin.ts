/**
 * Point the TypeScript client at the loopback mock UFPB server (tests only).
 *
 * Load with `node --import ./dist/tests/support/mock-origin.js ...`. With
 * `SIGAA_TEST_MOCK_ORIGIN=http://127.0.0.1:<port>` set, the registered UFPB
 * provider is replaced by one whose URLs live on that origin, so the unmodified
 * CLI and MCP server can run a full login and sync against the same mock the
 * Python reference uses through tests/support/python-mock-shim. Nothing else
 * changes: navigation, parsing, retries and the store are the production ones.
 */
import { replaceInstitutionForTesting } from "../../packages/sigaa-client/src/institutions/registry.js";
import { PROFILE, UfpbNavigator } from "../../packages/sigaa-client/src/institutions/ufpb.js";
import { loopbackProfile } from "./loopback.js";

export const ORIGIN_ENV = "SIGAA_TEST_MOCK_ORIGIN";

/** Replace the UFPB provider with one on `origin`; returns the restore function. */
export function installMockOrigin(origin: string): () => void {
  const profile = loopbackProfile(PROFILE, origin);
  return replaceInstitutionForTesting(PROFILE.key, { profile, navigator: new UfpbNavigator(profile) });
}

const configuredOrigin = process.env[ORIGIN_ENV];
if (configuredOrigin) installMockOrigin(configuredOrigin);
