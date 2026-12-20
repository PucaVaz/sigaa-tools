import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";

test("core static imports stay inside core", () => {
  const root = resolve("packages/core/src");
  for (const file of readdirSync(root, {recursive: true, encoding:"utf8"})) {
    if (!file.endsWith(".ts")) continue;
    const path = resolve(root, file);
    for (const match of readFileSync(path,"utf8").matchAll(/(?:from\s*|import\s*\(?\s*)["']([^"']+)["']/g)) {
      assert.ok(match[1].startsWith(".") && resolve(dirname(path), match[1]).startsWith(root + "/"), match[1]);
    }
  }
});
