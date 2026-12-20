#!/usr/bin/env node
/**
 * Build optional native N-API GPU addons (`metal` on macOS, `cuda` on Linux/Windows).
 *
 * Zero external npm dependencies: uses the system C++ compiler and Node's own
 * N-API headers (`node_api.h`). GPU backends are optional — when unbuilt or on
 * unsupported hardware, `solveChallenge` falls back cleanly to the CPU solver.
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = (process.argv[2] || "auto").toLowerCase();

function findNodeIncludeDir() {
  const candidates = [
    process.env.NODE_INCLUDE_DIR,
    resolve(dirname(process.execPath), "../include/node"),
    join(homedir(), "Library/Caches/node-gyp", process.versions.node, "include/node"),
    join(homedir(), ".cache/node-gyp", process.versions.node, "include/node"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(join(dir, "node_api.h"))) {
      return dir;
    }
  }
  throw new Error(
    `Could not locate node_api.h (checked: ${candidates.join(", ")}). Set NODE_INCLUDE_DIR.`,
  );
}

function runCompiler(cmd, args) {
  const res = spawnSync(cmd, args, { stdio: "inherit", cwd: root });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} exited with status ${res.status}`);
  }
}

function buildMetal() {
  if (process.platform !== "darwin") {
    console.log("Skipping Metal native addon (macOS only).");
    return;
  }
  const includeDir = findNodeIncludeDir();
  const src = join(root, "packages/sigaa-client/native/altcha_metal.mm");
  const outDir = join(root, "dist/packages/sigaa-client/native");
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, "altcha_metal.node");
  runCompiler("clang++", [
    "-ObjC++",
    "-std=c++17",
    "-O2",
    "-fobjc-arc",
    "-shared",
    "-undefined",
    "dynamic_lookup",
    `-I${includeDir}`,
    src,
    "-framework",
    "Metal",
    "-framework",
    "Foundation",
    "-o",
    out,
  ]);
  console.log(`Built Metal addon: ${out}`);
}

function buildCuda() {
  if (process.platform === "darwin") {
    console.log("Skipping CUDA native addon (Linux/Windows only).");
    return;
  }
  const includeDir = findNodeIncludeDir();
  const src = join(root, "packages/sigaa-client/native/altcha_cuda.cpp");
  const outDir = join(root, "dist/packages/sigaa-client/native");
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, "altcha_cuda.node");
  if (process.platform === "linux") {
    const compiler = spawnSync("which", ["c++"]).status === 0 ? "c++" : "g++";
    runCompiler(compiler, [
      "-std=c++17",
      "-O2",
      "-fPIC",
      "-shared",
      `-I${includeDir}`,
      src,
      "-ldl",
      "-o",
      out,
    ]);
    console.log(`Built CUDA addon: ${out}`);
    return;
  }
  throw new Error(
    `Automatic CUDA addon build on platform '${process.platform}' is not configured; compile ${src} against ${includeDir} as a shared N-API addon.`,
  );
}

if (target === "metal") {
  buildMetal();
} else if (target === "cuda") {
  buildCuda();
} else if (target === "auto") {
  if (process.platform === "darwin") buildMetal();
  else if (process.platform === "linux") buildCuda();
} else {
  console.error("Usage: node scripts/build-native.mjs [auto|metal|cuda]");
  process.exit(2);
}
