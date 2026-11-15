import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const baseURL = "http://127.0.0.1:1420";
let server = null;
try {
  await fetch(baseURL);
} catch {
  server = spawn("npm", ["run", "dev"], {
    stdio: ["ignore", "inherit", "inherit"],
    detached: true,
  });
  let ready = false;
  for (let retry = 0; retry < 240; ++retry) {
    try {
      if ((await fetch(baseURL)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((done) => setTimeout(done, 250));
  }
  if (!ready) throw Error("Yard development server did not become ready");
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1480, height: 960 },
  });
  await page.goto(baseURL);
  await page.waitForFunction(() => window.yard !== undefined);
  await page.locator("#manifest").fill(resolve("examples/stress/yard.json"));
  const openStart = performance.now();
  await page.locator("#open").click();
  await page.waitForFunction(
    () => window.yard?.project?.instanceCount === 8193,
    undefined,
    { timeout: 60000 },
  );
  const cachedOpenMs = performance.now() - openStart;
  // Opening continues (root selection, source) after project metadata lands;
  // measure the expansion itself, not overlap with that work.
  await page.waitForFunction(() => window.yard?.pending === 0);
  const expandStart = performance.now();
  await page.locator(".expand").first().click();
  await page.waitForFunction(
    () => document.querySelectorAll("#tree .tree-row").length === 251,
  );
  const firstPageExpandMs = performance.now() - expandStart;
  const metrics = await page.evaluate(async () => {
    const frames = [];
    await new Promise((done) => {
      let previous = performance.now();
      function frame(now) {
        frames.push(now - previous);
        previous = now;
        if (frames.length === 120) done();
        else requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    frames.sort((left, right) => left - right);
    return {
      frameP95Ms: frames[Math.floor(frames.length * 0.95)],
      frameMaxMs: frames.at(-1),
      renderedTreeRows: document.querySelectorAll("#tree .tree-row").length,
      renderedSymbolRows: document.querySelectorAll("#symbols .symbol-row")
        .length,
      jsHeapBytes: performance.memory?.usedJSHeapSize ?? null,
    };
  });
  const report = {
    date: new Date().toISOString(),
    cachedOpenMs,
    firstPageExpandMs,
    ...metrics,
    limits: {
      cachedOpenMs: 2000,
      firstPageExpandMs: 1000,
      frameP95Ms: 1000 / 30,
      renderedTreeRows: 251,
      renderedSymbolRows: 250,
    },
  };
  report.passed =
    report.cachedOpenMs < report.limits.cachedOpenMs &&
    report.firstPageExpandMs < report.limits.firstPageExpandMs &&
    report.frameP95Ms < report.limits.frameP95Ms &&
    report.renderedTreeRows <= report.limits.renderedTreeRows &&
    report.renderedSymbolRows <= report.limits.renderedSymbolRows;
  writeFileSync("docs/m4-ui-performance.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
} finally {
  await browser.close();
  if (server) {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
  }
}
