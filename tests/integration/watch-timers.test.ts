import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

function watch(interval: string, stopOnSecondRun = false) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { watchCommand, parseInterval } from './dist/apps/cli/src/sync-commands.js';
    import { WatchRun } from './dist/packages/sigaa-client/src/services/watch.js';
    let interrupt;
    const interrupted = new Promise(resolve => { interrupt = resolve; });
    const stop = setTimeout(() => interrupt(), 50);
    let runs = 0;
    await watchCommand({
      settings: {}, values: { interval: String(parseInterval(${JSON.stringify(interval)})) },
      out: () => {}, err: () => {}, interrupted,
      runWatch: async () => {
        runs++;
        if (${stopOnSecondRun} && runs === 2) interrupt();
        return new WatchRun('no_changes');
      },
    });
    clearTimeout(stop);
    console.log(JSON.stringify({ runs }));
  `], { encoding: "utf8", timeout: 2000 });
}

test("interrupting a watch sleep releases the timer without forcing process exit", () => {
  const result = watch("900");
  assert.equal(result.status, 0, `${result.error}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), { runs: 1 });
});

test("a watch interval longer than Node's timer limit does not poll immediately", () => {
  const result = watch("600h", true);
  assert.equal(result.status, 0, `${result.error}\n${result.stderr}`);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { runs: 1 });
});
