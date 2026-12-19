/**
 * Point the TypeScript CLI and MCP server at a loopback SIPAC (tests only).
 *
 * Load with `node --import ./dist/tests/support/mock-sipac.js ...`. With
 * `SIGAA_TEST_SIPAC_ORIGIN=http://127.0.0.1:<port>` set, every SipacClient the
 * CLI and MCP server build sends its requests there, while its URLs, host
 * checks and reports stay on the public SIPAC host, like the Python shim in
 * tests/support/python-mock-shim does for the reference.
 */
import { SipacClient } from "../../packages/sigaa-client/src/sipac.js";
import { replaceSipacClientFactoryForTesting } from "../../packages/sigaa-client/src/sipac-factory.js";

export const SIPAC_ORIGIN_ENV = "SIGAA_TEST_SIPAC_ORIGIN";

const configuredOrigin = process.env[SIPAC_ORIGIN_ENV];
if (configuredOrigin) replaceSipacClientFactoryForTesting(() => new SipacClient({ transportOrigin: configuredOrigin }));
