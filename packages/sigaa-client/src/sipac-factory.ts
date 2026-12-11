import { SipacClient } from "./sipac.js";

/** How the CLI and MCP server build their public SIPAC client. */
type SipacClientFactory = () => SipacClient;

const productionFactory: SipacClientFactory = () => new SipacClient();
let factory = productionFactory;

export function createSipacClient(): SipacClient {
  return factory();
}

/**
 * Test-only: build clients with `replacement` until the returned restore runs.
 *
 * Lets a test point the unmodified CLI and MCP server at a loopback SIPAC
 * (through SipacClient's transportOrigin), as the registry hook does for SIGAA.
 */
export function replaceSipacClientFactoryForTesting(replacement: SipacClientFactory): () => void {
  const previous = factory;
  factory = replacement;
  return () => {
    factory = previous;
  };
}
