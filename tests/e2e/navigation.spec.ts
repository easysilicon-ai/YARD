import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
const demo = resolve("examples/demo/yard.json");
async function open(page: any, project = demo) {
  await page.request.post("/api/rpc", {
    data: { manifest: project, action: "session_save", session: null },
  });
  await page.goto(`/?project=${encodeURIComponent(project)}`);
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await expect(page.locator("#manifest")).toHaveValue(project);
  await page.locator("#open").click();
  await expect
    .poll(
      () => page.evaluate(() => (window as any).yard.project?.manifest ?? null),
      { timeout: 60000 },
    )
    .toBe(project);
  await expect
    .poll(
      () =>
        page.evaluate(
          () => Object.keys((window as any).yard.bindings.reverse).length,
        ),
      { timeout: 60000 },
    )
    .toBeGreaterThan(0);
}
async function instance(page: any, name: string) {
  if (!(await page.getByRole("button", { name, exact: true }).isVisible()))
    await page.locator(".expand").first().click();
  await page.getByRole("button", { name, exact: true }).click();
  await expect(page.locator("#instance-path")).toHaveText(`tb.${name}`);
}
async function addCount(page: any, name: string) {
  await instance(page, name);
  await page.locator('[data-symbol="count"]').click();
  await expect(page.locator("#add-wave")).toBeEnabled();
  await page.locator("#add-wave").click();
  await expect
    .poll(() =>
      page.evaluate(
        (n: string) =>
          (window as any).yard.snapshot.displayed.some(
            (v: any) => v.path.join(".") === `tb.${n}.count`,
          ),
        name,
      ),
    )
    .toBe(true);
}

test("real FST: source selection, repeated instances, canvas reverse navigation, exact time and session", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page);
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot?.sidePanelVisible),
    )
    .toBe(false);
  await addCount(page, "u0");
  await addCount(page, "u1");
  // Source token click resolves through AST positions in the currently selected instance.
  const point = await page.evaluate(() => {
    const y = (window as any).yard;
    const text = y.editor.getModel().getValue().split("\n");
    const line = text.findIndex((s: string) => s.includes("else count <=")) + 1;
    const column = text[line - 1].indexOf("count") + 1;
    const at = y.editor.getScrolledVisiblePosition({
      lineNumber: line,
      column,
    });
    const rect = document.querySelector("#editor")!.getBoundingClientRect();
    return { x: rect.x + at.left + 8, y: rect.y + at.top + 8 };
  });
  await page.mouse.click(point.x, point.y);
  await expect(page.locator("#selected-symbol")).toHaveText("count");
  expect(
    await page.evaluate(() => (window as any).yard.currentSymbol.path),
  ).toEqual(["tb", "u1", "count"]);
  // The waveform is real canvas UI. Click its first signal row after selecting u1 in source.
  const frame = page.frames().find((f) => f.url().includes("/surfer/"))!;
  await frame.locator("canvas").click({ position: { x: 50, y: 84 } });
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.currentInstance.path.join(".")),
    )
    .toBe("tb.u0");
  await expect(page.locator("#selected-symbol")).toHaveText("count");
  // Cross the JS Number exact-integer limit without changing the signal selection.
  await page.locator("#cursor").fill("9007199254740993");
  await page.locator("#go-time").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.cursor))
    .toBe("9007199254740993");
  await page.locator("#cursor").fill("125000");
  await page.locator("#go-time").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.cursor))
    .toBe("125000");
  await page.locator("#save").click();
  await expect(page.locator("#notice")).toContainText("会话已保存");
  await page.reload();
  await page.locator("#manifest").fill(demo);
  await page.locator("#open").click();
  await expect
    .poll(
      () =>
        page.evaluate(() => (window as any).yard.snapshot?.displayed?.length),
      { timeout: 60000 },
    )
    .toBe(2);
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.cursor))
    .toBe("125000");
  await page.locator("#load-wave").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot.displayed.length),
    )
    .toBe(0);
  await addCount(page, "u1");
  expect(errors).toEqual([]);
  await page.screenshot({ path: "test-results/yard-demo.png" });
});

test("generate and escaped signal paths map without confusing instances", async ({
  page,
}) => {
  await open(page);
  await page.locator(".expand").first().click();
  const lane = page.locator(".tree-row").filter({
    has: page.getByRole("button", { name: "lanes[1]", exact: true }),
  });
  await lane.locator(".expand").click();
  await page.getByRole("button", { name: "unit_counter", exact: true }).click();
  await page.locator('[data-symbol="count"]').click();
  await page.locator("#add-wave").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.selected))
    .toEqual(["tb", "lanes[1]", "unit_counter", "count"]);
  await page.getByRole("button", { name: "tb", exact: true }).click();
  await page.locator('[data-symbol="status.ready"]').click();
  await expect(page.locator("#add-wave")).toBeEnabled();
  await page.locator("#add-wave").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.selected))
    .toEqual(["tb", "status", "ready"]);
  expect(
    await page.evaluate(() => (window as any).yard.currentSymbol.path),
  ).toEqual(["tb", "status.ready"]);
});

test("real SPI and UVM waveform projects load and bind", async ({ page }) => {
  for (const project of ["spi", "uvm"]) {
    await open(page, resolve(`examples/${project}/yard.json`));
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).yard.waveIdentity?.provenance),
      )
      .toBe("verified");
    const names = await page.locator(".symbol-row").allTextContents();
    expect(
      names.some((n) => n.includes(project === "spi" ? "HCLK" : "clk")),
    ).toBe(true);
    const row = page
      .locator(".symbol-row")
      .filter({ has: page.locator("i.bound") })
      .first();
    await row.click();
    await page.locator("#add-wave").click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).yard.snapshot.displayed.length),
      )
      .toBeGreaterThan(0);
    await page.screenshot({ path: `test-results/yard-${project}.png` });
  }
});

test("static driver/load tracing crosses ports and navigates function definitions", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await page.locator("#manifest").fill(resolve("examples/trace/yard.json"));
  await page.locator("#open").click();
  await expect(page.locator('[data-symbol="result"]')).toBeVisible();
  await page.locator('[data-symbol="result"]').click();
  await page.locator("#trace-tab").click();
  await page.locator("#trace-controls").uncheck();
  await page.locator("#trace-depth").fill("12");
  await page.locator("#drivers").click();
  await expect(page.locator("#trace-results")).toContainText("trace_top.data");
  await expect(page.locator("#trace-results")).toContainText(
    "trace_top.a.dout",
  );
  await page
    .locator(".trace-symbol")
    .filter({ hasText: "trace_top.a.dout" })
    .first()
    .click();
  await expect(page.locator("#instance-path")).toHaveText("trace_top.a");
  await expect(page.locator("#selected-symbol")).toHaveText("dout");
  await page.locator("#calls .call-definition").first().click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(3);
  await page.locator("#back").click();
  await expect(page.locator("#instance-path")).toHaveText("trace_top.a");
  await page.getByRole("button", { name: "trace_top", exact: true }).click();
  await page.locator('[data-symbol="data"]').click();
  await page.locator("#loads").click();
  await expect(page.locator("#trace-results")).toContainText(
    "trace_top.result",
  );
  await page.screenshot({ path: "test-results/yard-trace.png" });
});

test("Verdi-style source navigation: double-click driver and step through loads", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await page.locator("#manifest").fill(resolve("examples/trace/yard.json"));
  await page.locator("#open").click();
  await expect(page.locator('[data-symbol="result"]')).toBeVisible();
  await expect(page.locator("#wave-sheet")).toBeVisible();
  await expect(page.locator("#trace-sheet")).toBeHidden();
  const trackable = page.locator(".view-lines .trackable-signal").first();
  await expect(trackable).toBeVisible();
  expect(
    await trackable.evaluate((element) => getComputedStyle(element).cursor),
  ).toBe("pointer");

  const resultPoint = await page.evaluate(() => {
    const editor = (window as any).yard.editor;
    const lineNumber = 17;
    const column =
      editor.getModel().getLineContent(lineNumber).indexOf("result") + 1;
    const point = editor.getScrolledVisiblePosition({ lineNumber, column });
    const rect = document.querySelector("#editor")!.getBoundingClientRect();
    return { x: rect.x + point.left + 6, y: rect.y + point.top + 8 };
  });
  await page.mouse.click(resultPoint.x, resultPoint.y);
  await expect(page.locator("#trace-driver")).toBeEnabled();
  await expect(page.locator("#trace-load")).toBeEnabled();
  await expect(page.locator('[data-symbol="result"]')).toHaveClass(
    /selected-signal/,
  );
  await expect
    .poll(() => page.locator(".view-lines .selected-symbol-highlight").count())
    .toBeGreaterThan(0);
  expect(
    await page
      .locator(".view-lines .selected-symbol-highlight")
      .allTextContents(),
  ).toEqual(expect.arrayContaining(["result"]));
  await page.mouse.dblclick(resultPoint.x, resultPoint.y);
  await expect
    .poll(() =>
      page.evaluate(() => ({
        line: (window as any).yard.editor.getPosition().lineNumber,
        instance: (window as any).yard.currentInstance.path.join("."),
      })),
    )
    .toEqual({ line: 10, instance: "trace_top.b" });
  await expect(page.locator("#trace-position")).toHaveText("Driver 1/2");
  await expect(page.locator("#trace-driver")).toBeEnabled();
  await expect(page.locator("#trace-load")).toBeEnabled();

  await page.locator(".instance-label", { hasText: "trace_top" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.currentInstance.path.join(".")),
    )
    .toBe("trace_top");
  await page.locator('[data-symbol="clk"]').click();
  await expect(page.locator("#trace-tab")).toHaveText("TRACE");
  await page.locator("#trace-tab").click();
  await expect(page.locator("#trace-sheet")).toBeVisible();
  await expect(page.locator("#wave-sheet")).toBeHidden();
  await expect(page.locator("#trace-results")).toContainText("静态 loads");
  await page.locator("#trace-load").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(20);
  await expect(page.locator("#trace-position")).toHaveText("Load 1/2");
  await expect(page.locator("#trace-next")).toBeEnabled();
  await page.locator("#trace-next").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(22);
  await expect(page.locator("#trace-position")).toHaveText("Load 2/2");
  await page.locator("#trace-previous").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(20);
  await page.locator("#wave-tab").click();
  await expect(page.locator("#wave-sheet")).toBeVisible();
});

test("M4 progress, cancellation, diagnostics and hierarchy pagination", async ({
  page,
}) => {
  const stress = resolve("examples/stress/yard.json");
  await page.goto("/");
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await page.locator("#manifest").fill(stress);
  await page.locator("#open").click();
  await expect
    .poll(
      () => page.evaluate(() => (window as any).yard.project?.instanceCount),
      {
        timeout: 30000,
      },
    )
    .toBe(8193);
  await page.locator(".expand").first().click();
  await expect(
    page.locator("#tree > .tree-node > .tree-children > .tree-node"),
  ).toHaveCount(250);
  await expect(
    page.locator("#tree > .tree-node > .tree-children > .load-more"),
  ).toBeVisible();
  await page.locator("#diagnostics").click();
  await expect(page.locator("#diagnostic-dialog")).toBeVisible();
  await expect(page.locator("#diagnostic-list")).toContainText(
    "Verilator 5.051",
  );
  await page.locator('#diagnostic-dialog button[aria-label="关闭"]').click();
  const buildId = await page.evaluate(
    () => (window as any).yard.project.buildId,
  );
  await page.locator("#rebuild").click();
  await expect(page.locator("#job-progress")).toBeVisible();
  await expect
    .poll(
      () =>
        page
          .locator("#progress")
          .evaluate((element: HTMLProgressElement) => element.value),
      { timeout: 30000 },
    )
    .toBeGreaterThanOrEqual(52);
  await page.locator("#cancel-job").click();
  await expect(page.locator("#notice")).toContainText("任务已取消", {
    timeout: 10000,
  });
  const current = await page.request.post("/api/rpc", {
    data: { manifest: stress, action: "info" },
  });
  expect((await current.json()).result.buildId).toBe(buildId);
  expect(await page.evaluate(() => (window as any).yard.project.buildId)).toBe(
    buildId,
  );
});

test("complex SoC fixture loads generated hierarchy and internal waveform", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await page
    .locator("#manifest")
    .fill(resolve("examples/complex_soc/yard.json"));
  await page.locator("#open").click();
  await expect(page.locator("#project-status")).toContainText(
    "Complex mini SoC",
  );
  await expect(page.locator("#instance-count")).toHaveText("17");
  await expect(page.locator("#wave-state")).toContainText("verified", {
    timeout: 60000,
  });

  const root = page
    .locator(".tree-row")
    .filter({ hasText: "complex_soc_tb" })
    .first();
  await root.locator(".expand").click();
  const dut = page.locator(".tree-row").filter({ hasText: "dut" }).first();
  await dut.locator(".instance-label").click();
  await expect(page.locator('[data-symbol="engine_data"]')).toBeVisible();
  const hierarchySignalPoint = await page.evaluate(() => {
    const editor = (window as any).yard.editor;
    const model = editor.getModel();
    const lineNumber = 5;
    const column = model.getLineContent(lineNumber).indexOf("clk") + 1;
    editor.revealPositionInCenter({ lineNumber, column });
    const point = editor.getScrolledVisiblePosition({ lineNumber, column });
    const rect = document.querySelector("#editor")!.getBoundingClientRect();
    return { x: rect.x + point.left + 4, y: rect.y + point.top + 8 };
  });
  await page.mouse.click(hierarchySignalPoint.x, hierarchySignalPoint.y);
  await expect(page.locator("#selected-symbol")).toHaveText("clk");
  await expect
    .poll(() =>
      page.locator(".view-lines .selected-symbol-highlight").allTextContents(),
    )
    .toContain("clk");
  await page.locator('[data-symbol="engine_data"]').click();
  await expect(page.locator("#trace-driver")).toBeEnabled();
  await expect(page.locator("#trace-load")).toBeEnabled();
  await expect(page.locator("#add-wave")).toBeEnabled();
  await page.locator("#add-wave").click();
  await expect(page.locator("#notice")).toContainText("engine_data");

  await dut.locator(".expand").click();
  const telemetry = page
    .locator(".tree-row")
    .filter({ hasText: "u_telemetry" })
    .first();
  await telemetry.locator(".expand").click();
  await expect(
    page.locator(".tree-row").filter({ hasText: "generated_lanes[2]" }).first(),
  ).toBeVisible();

  await dut.locator(".instance-label").click();
  const instancePoint = await page.evaluate(() => {
    const editor = (window as any).yard.editor;
    const model = editor.getModel();
    let lineNumber = 1;
    for (; lineNumber <= model.getLineCount(); lineNumber++)
      if (model.getLineContent(lineNumber).includes("u_ingress_fifo")) break;
    const column =
      model.getLineContent(lineNumber).indexOf("u_ingress_fifo") + 1;
    editor.revealPositionInCenter({ lineNumber, column });
    const point = editor.getScrolledVisiblePosition({ lineNumber, column });
    const rect = document.querySelector("#editor")!.getBoundingClientRect();
    return { x: rect.x + point.left + 4, y: rect.y + point.top + 8 };
  });
  await expect(
    page.locator(".view-lines .trackable-instance").first(),
  ).toBeVisible();
  await page.mouse.click(instancePoint.x, instancePoint.y);
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.currentInstance.path.join(".")),
    )
    .toBe("complex_soc_tb.dut.u_ingress_fifo");

  await dut.locator(".instance-label").click();
  await page.locator('[data-symbol="ingress_full"]').click();
  await page.locator("#trace-driver").click();
  await expect
    .poll(() =>
      page.evaluate(() => ({
        instance: (window as any).yard.currentInstance.path.join("."),
        line: (window as any).yard.editor.getPosition().lineNumber,
      })),
    )
    .toEqual({
      instance: "complex_soc_tb.dut.u_ingress_fifo",
      line: 21,
    });
});

test("hierarchy width and source height can be resized and persist", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await page.evaluate(() => localStorage.removeItem("yard:pane-layout:v1"));
  await page.reload();
  await page.waitForFunction(() => (window as any).yard !== undefined);

  const sidebarBefore = await page
    .locator("aside")
    .evaluate((element) => element.getBoundingClientRect().width);
  const sidebarHandle = await page.locator("#sidebar-resizer").boundingBox();
  expect(sidebarHandle).not.toBeNull();
  await page.mouse.move(sidebarHandle!.x + 3, sidebarHandle!.y + 50);
  await page.mouse.down();
  await page.mouse.move(sidebarHandle!.x + 93, sidebarHandle!.y + 50, {
    steps: 5,
  });
  await page.mouse.up();
  const sidebarAfter = await page
    .locator("aside")
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(sidebarAfter).toBeGreaterThan(sidebarBefore + 70);

  const sourceBefore = await page
    .locator("#source")
    .evaluate((element) => element.getBoundingClientRect().height);
  const sourceHandle = await page.locator("#source-resizer").boundingBox();
  expect(sourceHandle).not.toBeNull();
  await page.mouse.move(sourceHandle!.x + 100, sourceHandle!.y + 3);
  await page.mouse.down();
  await page.mouse.move(sourceHandle!.x + 100, sourceHandle!.y - 73, {
    steps: 5,
  });
  await page.mouse.up();
  const sourceAfter = await page
    .locator("#source")
    .evaluate((element) => element.getBoundingClientRect().height);
  expect(sourceAfter).toBeLessThan(sourceBefore - 55);

  const stored = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("yard:pane-layout:v1")!),
  );
  expect(stored).toEqual({
    sidebarWidth: Math.round(sidebarAfter),
    sourceHeight: Math.round(sourceAfter),
  });
  await page.reload();
  await expect(page.locator("#sidebar-resizer")).toHaveAttribute(
    "aria-valuenow",
    String(stored.sidebarWidth),
  );
  await expect(page.locator("#source-resizer")).toHaveAttribute(
    "aria-valuenow",
    String(stored.sourceHeight),
  );
});
