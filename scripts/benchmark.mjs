import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import os from "node:os";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1480, height: 960 } });
await page.goto("http://127.0.0.1:1420");
const output = {
  date: new Date().toISOString(),
  platform: os.platform(),
  arch: os.arch(),
  cpu: os.cpus()[0].model,
  memoryBytes: os.totalmem(),
  samples: [],
};
for (const name of ["demo", "spi", "uvm"]) {
  await page.locator("#manifest").fill(resolve(`examples/${name}/yard.json`));
  const start = performance.now();
  await page.locator("#open").click();
  await page.waitForFunction(
    () =>
      window.yard?.waveIdentity &&
      document.querySelector("#notice").textContent.includes("波形已加载"),
  );
  const openMs = performance.now() - start;
  const data = await page.evaluate(() => ({
    project: window.yard.project,
    wave: window.yard.waveIdentity,
    snapshot: window.yard.snapshot,
  }));
  const times = [];
  for (let i = 0; i < 12; ++i) {
    const time = performance.now();
    await page.evaluate(async () => {
      const y = window.yard;
      const response = await fetch("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          manifest: y.project.manifest,
          action: "instance",
          id: y.project.root,
        }),
      });
      await response.json();
    });
    times.push(performance.now() - time);
  }
  const wasm = await page.frames()[1].evaluate(async () => {
    const state = await window.yardSurfer.snapshot(true);
    return {
      variables: state.variables.length,
      timescale: state.timescale,
      maxTime: state.maxTime,
      memory: state.wasmMemoryBytes,
    };
  });
  output.samples.push({
    name,
    openMs,
    queryP95Ms: times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)],
    build: data.project,
    wave: data.wave,
    wasm,
  });
}
// Compare loading the very same SPI file through Surver in a fresh iframe.
await page.goto("http://127.0.0.1:1420/surfer/index.html#dev");
await page.waitForFunction(() => window.yardSurfer);
// Surfer's URL loader recognizes the Surver server handshake.
await page.goto(
  "http://127.0.0.1:1420/surfer/index.html?load_url=http%3A%2F%2F127.0.0.1%3A1420%2Fsurver%2Fyard-local#dev",
);
const remoteStart = performance.now();
await page.waitForFunction(() => !!window.yardSurfer);
let remoteState;
for (let attempt = 0; attempt < 600; ++attempt) {
  remoteState = await page.evaluate(() => window.yardSurfer.snapshot(false));
  if (remoteState?.loaded) break;
  await page.waitForTimeout(100);
}
if (!remoteState?.loaded) throw Error("Surver did not load");
output.surver = {
  loadMs: performance.now() - remoteStart,
  state: await page.evaluate(() => window.yardSurfer.snapshot(true)),
};
writeFileSync("docs/benchmark.json", JSON.stringify(output, null, 2));
await browser.close();
