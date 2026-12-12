/**
 * The shipped institution registry, pinned to the shipped providers.
 *
 * `onboard init` edits the registry in a real checkout, so a branch onboarding
 * a new institution has an extra provider listed. Scaffold tests start from
 * this pinned copy so they assert exact output without depending on which
 * providers the checkout under test happens to list.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { REGISTRY_PATH } from "../../packages/sigaa-client/src/onboard/scaffold.js";

export const SHIPPED_PROVIDERS = ["ufcg", "ufg", "ufpb"];

const IMPORT_LINE = /^import \* as [a-z][a-z0-9_]* from "\.\/[a-z][a-z0-9_]*\.js";\n/gm;
const MODULES_LINE = /^const MODULES = \[[^\]]*\];$/m;

export function pristineRegistry(): string {
  const source = readFileSync(resolve(REGISTRY_PATH), "utf8");
  const firstImport = source.search(IMPORT_LINE);
  const imports = SHIPPED_PROVIDERS.map(key => `import * as ${key} from "./${key}.js";\n`).join("");
  return (source.slice(0, firstImport) + imports + source.slice(firstImport).replace(IMPORT_LINE, ""))
    .replace(MODULES_LINE, `const MODULES = [${SHIPPED_PROVIDERS.join(", ")}];`);
}
