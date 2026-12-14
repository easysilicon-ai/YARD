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
          () => (window as any).yard.bindings?.summary?.matched ?? 0,
        ),
      { timeout: 60000 },
    )
    .toBeGreaterThan(0);
}
// Clicks start asynchronous navigation; wait until the UI has no work in flight.
async function settle(page: any) {
  await page.waitForFunction(() => (window as any).yard.pending === 0);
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

test("real FST: clicking a Surfer signal name preserves source position and instance across session restore", async ({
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
  await settle(page);
  const sourceState = () =>
    page.evaluate(() => {
      const { currentFile, currentInstance, currentSymbol, editor } = (
        window as any
      ).yard;
      return {
        file: currentFile,
        instance: currentInstance.path,
        symbol: currentSymbol?.path,
        selection: editor.getSelection(),
        scroll: [editor.getScrollTop(), editor.getScrollLeft()],
      };
    });
  const before = await sourceState();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.selected))
    .toEqual(["tb", "u1", "count"]);
  // The name column focuses the u0 row while the source stays on u1's assignment.
  const frame = page.frames().find((f) => f.url().includes("/surfer/"))!;
  await frame.locator("canvas").click({ position: { x: 50, y: 84 } });
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.selected))
    .toEqual(["tb", "u0", "count"]);
  await settle(page);
  expect(await sourceState()).toEqual(before);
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
  await settle(page);
  await expect(page.locator("#instance-path")).toHaveText("tb.u1");
  expect((await sourceState()).selection.positionLineNumber).toBe(
    before.selection.positionLineNumber,
  );
  await page.locator("#wave-path").fill(".yard/run/wave.fst");
  await page.locator("#load-wave").click();
  await settle(page);
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot.displayed.length),
    )
    .toBe(0);
  await expect(page.locator("#notice")).toContainText("波形已加载");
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

test("double-clicking a bus name unfolds its packed bits and folds them again", async ({
  page,
}) => {
  await open(page);
  await addCount(page, "u0");
  const canvas = page.frameLocator("iframe").locator("canvas");
  const bits = () =>
    page.evaluate(() => (window as any).yard.snapshot.displayed[0]?.bits);
  await expect.poll(bits).toEqual([]);
  await canvas.dblclick({ position: { x: 56, y: 84 } });
  await expect.poll(bits).toEqual([7, 6, 5, 4, 3, 2, 1, 0]);
  // egui treats consecutive clicks within 600 ms as a single multi-click gesture.
  await page.waitForTimeout(650);
  await canvas.dblclick({ position: { x: 56, y: 84 } });
  await expect.poll(bits).toEqual([]);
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
  const manifest = resolve("examples/trace/yard.json");
  await page.goto(`/?project=${encodeURIComponent(manifest)}`);
  await page.waitForFunction(() => (window as any).yard !== undefined);
  await expect(page.locator("#manifest")).toHaveValue(manifest);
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
  await expect(page.locator("#trace-results")).toContainText("查看可跳转位置");
  await expect(page.locator(".trace-card")).toHaveCount(0);
  await page.locator("#trace-load").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(20);
  await expect(page.locator("#trace-position")).toHaveText("Load 1/2");
  await expect(page.locator(".trace-location")).toHaveCount(2);
  await expect(page.locator(".trace-card")).toHaveCount(0);
  await expect(page.locator("#trace-next")).toBeEnabled();
  await page.locator("#trace-next").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(22);
  await expect(page.locator("#trace-position")).toHaveText("Load 2/2");
  await expect(
    page.locator(".trace-location[aria-current=true]"),
  ).toContainText("L22");
  await page.locator("#trace-previous").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.editor.getPosition().lineNumber),
    )
    .toBe(20);
  await page.locator('[data-symbol="data"]').click();
  await expect(page.locator("#trace-results")).toContainText("查看可跳转位置");
  await expect(page.locator(".trace-location, .trace-card")).toHaveCount(0);
  await page.locator("#wave-tab").click();
  await expect(page.locator("#wave-sheet")).toBeVisible();
});

test("array Loads follows fixed subscripts and keeps possible dynamic reads", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .locator("#manifest")
    .fill(resolve("examples/array_trace/yard.json"));
  await page.locator("#open").click();
  await expect(page.locator('[data-symbol="data"]')).toBeVisible();
  await page.locator("#trace-tab").click();
  async function clickSource(lineText: string, token: string, offset = 0) {
    const point = await page.evaluate(
      ({ lineText, token, offset }) => {
        const editor = (window as any).yard.editor;
        const model = editor.getModel();
        const lineNumber =
          model
            .getLinesContent()
            .findIndex((line: string) => line.includes(lineText)) + 1;
        const column =
          model.getLineContent(lineNumber).indexOf(token) + offset + 1;
        const position = { lineNumber, column };
        editor.revealPositionInCenter(position);
        const point = editor.getScrolledVisiblePosition(position);
        const rect = document.querySelector("#editor")!.getBoundingClientRect();
        return { x: rect.x + point.left + 2, y: rect.y + point.top + 8 };
      },
      { lineText, token, offset },
    );
    await page.mouse.click(point.x, point.y);
    await settle(page);
  }

  await clickSource("assign first", "data[7]", 5);
  await expect(page.locator("#selected-symbol")).toHaveText("data[7]");
  await page.locator("#trace-load").click();
  const results = page.locator("#trace-results");
  await expect(results).toContainText("data[7] · Load · 5 个位置");
  await expect(results).toContainText("values[11]");
  await expect(results).toContainText("动态下标，可能命中");
  await expect(results).toContainText("assign whole = data");
  await expect(results).not.toContainText("values[9];");

  const reader = page.getByRole("button", { name: "dut", exact: true });
  if (!(await reader.isVisible()))
    await page.locator("#tree .expand").first().click();
  await reader.click();
  await expect(page.locator('[data-symbol="values"]')).toBeVisible();
  await clickSource("assign dynamic_value", "values[9 + index]");
  await expect(page.locator("#selected-symbol")).toHaveText("values");
  await page.locator("#trace-load").click();
  await expect(results).toContainText("values[9];");
  await expect(results).toContainText("values[11]");

  await page
    .getByRole("button", { name: "array_trace_top", exact: true })
    .click();
  await page.locator('[data-symbol="data"]').click();
  await page.locator("#trace-load").click();
  await expect(results).toContainText("data · Load · 6 个位置");
  await expect(results).toContainText("values[9];");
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
  await open(page, resolve("examples/complex_soc/yard.json"));
  await settle(page);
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
  await settle(page);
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

  await telemetry.locator(".instance-label").click();
  await page.locator('[data-symbol="lane_count"]').click();
  await page.locator("#trace-tab").click();
  await settle(page);
  const editorInput = page.locator("#editor textarea");
  await editorInput.focus();
  // macOS may send a composed key value for Option+W, with code still KeyW.
  await editorInput.dispatchEvent("keydown", {
    key: "∑",
    code: "KeyW",
    altKey: true,
    bubbles: true,
  });
  await expect(page.locator("#wave-sheet")).toBeVisible();
  await expect(page.locator("#notice")).toContainText("加入 4 个波形信号");
  expect(
    await page.evaluate(() =>
      (window as any).yard.snapshot.displayed
        .filter((item: any) => item.path.at(-2) === "lane_count")
        .map((item: any) => [item.path.at(-1), item.label]),
    ),
  ).toEqual([
    ["[0]", "lane_count[0] [31:0]"],
    ["[1]", "lane_count[1] [31:0]"],
    ["[2]", "lane_count[2] [31:0]"],
    ["[3]", "lane_count[3] [31:0]"],
  ]);

  const canvas = page.frameLocator("iframe").locator("canvas");
  const box = (await canvas.boundingBox())!;
  // engine_data is the first row, followed by lane_count[0] through [3].
  await page.evaluate(() => (window as any).yard.editor.focus());
  await page.keyboard.press("x");
  await canvas.dblclick({
    position: { x: Math.round(box.width * 0.65), y: 84 + 4 * 19 },
  });
  await expect(page.locator("#instance-path")).toHaveText(
    "complex_soc_tb.dut.u_telemetry.generated_lanes[3].u_monitor",
  );
  await expect(page.locator("#trace-position")).toHaveText("Driver 1/2");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { editor } = (window as any).yard;
        return editor
          .getModel()
          .getLineContent(editor.getPosition().lineNumber);
      }),
    )
    .toContain("event_count <=");
  const driverValue = page.locator(
    '.source-wave-value[data-signal="event_count"][data-line="15"]',
  );
  await expect(driverValue).toHaveAttribute(
    "aria-label",
    /generated_lanes\[3\]\.u_monitor\.event_count @ \d+/,
  );
  // A name click must also leave an active cross-instance Driver trace intact.
  await canvas.click({ position: { x: 55, y: 84 } });
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot.selected?.at(-1)),
    )
    .toBe("engine_data");
  await settle(page);
  await expect(page.locator("#trace-position")).toHaveText("Driver 1/2");
  await expect(page.locator("#instance-path")).toHaveText(
    "complex_soc_tb.dut.u_telemetry.generated_lanes[3].u_monitor",
  );
  await page.locator("#load-wave").click();
  await settle(page);
  await expect(page.locator("#instance-path")).toHaveText(
    "complex_soc_tb.dut.u_telemetry.generated_lanes[3].u_monitor",
  );
  await page.locator("#cursor").fill("35000");
  await page.locator("#go-time").click();
  await expect(driverValue).toHaveAttribute(
    "aria-label",
    /u_monitor\.event_count @ 35000/,
  );
  await expect(page.locator("#trace-position")).toHaveText("Driver 1/2");
  await page.evaluate(() => (window as any).yard.editor.focus());
  await page.keyboard.press("x");
  await telemetry.locator(".instance-label").click();

  await page.locator('[data-symbol="lane_total"]').click();
  await settle(page);
  await page
    .locator(".view-lines .selected-symbol-highlight")
    .first()
    .click({ button: "right" });
  const addWaveMenu = page.getByRole("menuitem", {
    name: /加入当前实例的波形/,
  });
  // Monaco attaches the menu's mouseup handler 100 ms after opening.
  await addWaveMenu.click({ delay: 150 });
  await settle(page);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).yard.snapshot.displayed.filter(
            (item: any) => item.path.at(-2) === "lane_total",
          ).length,
      ),
    )
    .toBe(4);

  await dut.locator(".instance-label").click();
  await settle(page);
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

test("design-wide signal search, signal filter and batch add to waveform", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page);
  await page.locator("#search-mode").selectOption("signal");
  await page.locator("#search").fill("tb.u1.cou*");
  await expect(page.locator(".signal-hit")).toHaveCount(1);
  await expect(page.locator(".search-summary")).toContainText("1");
  await page.locator(".signal-hit").first().click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.currentSymbol?.path))
    .toEqual(["tb", "u1", "count"]);
  await expect(page.locator("#instance-path")).toHaveText("tb.u1");
  await page.locator("#search").fill("count");
  await expect
    .poll(() => page.locator(".signal-hit").count())
    .toBeGreaterThanOrEqual(4);
  // Per-instance filter is evaluated server-side.
  await page.locator("#symbol-filter").fill("cou*");
  await expect(page.locator(".symbol-row")).toHaveCount(1);
  await page.locator("#symbol-filter").fill("");
  await page.locator("#ports-only").click();
  await expect
    .poll(() => page.locator(".symbol-row").count())
    .toBeGreaterThan(0);
  const before = await page.evaluate(
    () => (window as any).yard.snapshot.displayed.length,
  );
  await page.locator("#add-visible").click();
  await expect(page.locator("#notice")).toContainText("加入");
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot.displayed.length),
    )
    .toBeGreaterThan(before);
  // Hover shows declaration facts and binding state.
  await page.locator('[data-symbol="count"]').click();
  const point = await page.evaluate(() => {
    const y = (window as any).yard;
    const loc = y.currentSymbol.location;
    const at = y.editor.getScrolledVisiblePosition({
      lineNumber: loc.line,
      column: loc.column + 1,
    });
    const rect = document.querySelector("#editor")!.getBoundingClientRect();
    return { x: rect.x + at.left + 4, y: rect.y + at.top + 8 };
  });
  await page.mouse.move(point.x, point.y);
  await expect(page.locator(".monaco-hover").first()).toContainText("bit", {
    timeout: 10000,
  });
  expect(errors).toEqual([]);
});

test("double-clicking a waveform edge jumps to the signal driver in source", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page);
  await addCount(page, "u0");
  // Move the source focus elsewhere so the double-click has to navigate back.
  await instance(page, "u1");
  await page.locator('[data-symbol="count"]').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.currentSymbol?.path))
    .toEqual(["tb", "u1", "count"]);
  const frame = page.frames().find((f) => f.url().includes("/surfer/"))!;
  const canvas = frame.locator("canvas");
  const box = (await canvas.boundingBox())!;
  // Row y matches the existing single-click test; x lands in the wave area.
  await canvas.dblclick({
    position: { x: Math.round(box.width * 0.6), y: 84 },
  });
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot?.activation?.seq ?? 0),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.currentSymbol?.path))
    .toEqual(["tb", "u0", "count"]);
  await expect(page.locator("#instance-path")).toHaveText("tb.u0");
  // Not the declaration: the editor must sit on a statement that writes count.
  await expect(page.locator("#trace-position")).toHaveText(/^Driver 1\/\d+$/);
  const state = await page.evaluate(() => {
    const y = (window as any).yard;
    const line = y.editor.getPosition().lineNumber;
    return {
      line,
      declaration: y.currentSymbol.location.line,
      text: y.editor.getModel().getLineContent(line).trim(),
    };
  });
  expect(state.line).not.toBe(state.declaration);
  expect(state.text).toContain("count <=");
  await expect(page.locator("#notice")).toContainText("Driver 1/");
  // The remaining static candidates stay reachable.
  await page.locator("#trace-next").click();
  await expect(page.locator("#trace-position")).toHaveText(/^Driver 2\//);
  expect(errors).toEqual([]);
});

test("waveform double-click ranks real assignments before the declaration initializer", async ({
  page,
}) => {
  await open(page);
  await instance(page, "u0");
  await page.locator('[data-symbol="clk"]').click();
  await expect(page.locator("#add-wave")).toBeEnabled();
  await page.locator("#add-wave").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot.displayed.length),
    )
    .toBe(1);
  // Show something else in source so the double-click must navigate.
  await instance(page, "u1");
  const frame = page.frames().find((f) => f.url().includes("/surfer/"))!;
  const canvas = frame.locator("canvas");
  const box = (await canvas.boundingBox())!;
  await canvas.dblclick({
    position: { x: Math.round(box.width * 0.5), y: 84 },
  });
  await expect(page.locator("#trace-position")).toHaveText(/^Driver 1\/2$/);
  const text = await page.evaluate(() => {
    const y = (window as any).yard;
    return y.editor
      .getModel()
      .getLineContent(y.editor.getPosition().lineNumber)
      .trim();
  });
  // tb declares `logic clk = 0;` and toggles it in an always block.
  expect(text).toContain("always");
  expect(text).not.toMatch(/logic\s+clk/);
  await page.locator("#trace-next").click();
  await expect(page.locator("#trace-position")).toHaveText(/^Driver 2\/2$/);
  const initializer = await page.evaluate(() => {
    const y = (window as any).yard;
    return y.editor
      .getModel()
      .getLineContent(y.editor.getPosition().lineNumber)
      .trim();
  });
  expect(initializer).toMatch(/logic\s+clk/);
});

test("failed opens preserve the active design and saved wave, then a static project clears the viewer", async ({
  page,
}) => {
  await open(page);
  await settle(page);
  const wavePath = await page.locator("#wave-path").inputValue();
  await page
    .locator("#manifest")
    .fill(resolve("examples/missing-project/yard.json"));
  await page.locator("#open").click();
  await settle(page);
  await expect(page.locator("#notice")).toHaveClass(/error/);
  await addCount(page, "u0");
  await settle(page);
  await page.locator("#wave-path").fill(wavePath + ".missing");
  await page.locator("#load-wave").click();
  await settle(page);
  await expect(page.locator("#notice")).toContainText(
    "Waveform does not exist",
  );
  await expect(page.locator("#add-wave")).toBeEnabled();
  await page.locator("#save").click();
  await settle(page);
  const saved = await page.request.post("/api/rpc", {
    data: { manifest: demo, action: "session_load" },
  });
  expect((await saved.json()).result.wavePath).toBe(wavePath);
  const viewer = await page.locator("#wave-container iframe").elementHandle();
  const other = resolve("examples/trace/yard.json");
  await page.request.post("/api/rpc", {
    data: { manifest: other, action: "session_save", session: null },
  });
  await page.locator("#manifest").fill(other);
  await page.locator("#open").click();
  await settle(page);
  await expect(page.locator("#instance-path")).toHaveText("trace_top");
  await expect(page.locator("#wave-state")).toHaveText("等待波形");
  await expect(page.locator("#time-status")).toHaveText("时间单位随波形");
  expect(await viewer!.evaluate((node) => node.isConnected)).toBe(false);
  expect(
    await page.evaluate(() => {
      const y = (window as any).yard;
      return [y.snapshot, y.waveIdentity, y.bindings, y.bindingCache.size];
    }),
  ).toEqual([null, null, null, 0]);
});

test("an older instance search cannot overwrite a newer signal search", async ({
  page,
}) => {
  await open(page);
  await settle(page);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const first = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route("**/api/rpc", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "search" && body.query === "u0") {
      const response = await route.fetch();
      started();
      await wait;
      await route.fulfill({ response });
    } else await route.continue();
  });
  await page.locator("#search").fill("u0");
  await first;
  try {
    await page.locator("#search-mode").selectOption("signal");
    await page.locator("#search").fill("tb.u1.cou*");
    await expect(page.locator(".signal-hit")).toHaveCount(1);
  } finally {
    release();
  }
  await settle(page);
  await expect(page.locator(".signal-hit")).toHaveAttribute(
    "title",
    "tb.u1.count",
  );
});

test("clicking two different references quickly does not navigate to the driver", async ({
  page,
}) => {
  await open(page);
  await settle(page);
  const refs = page
    .locator(".view-line .trackable-signal")
    .filter({ hasText: /^count0$/ });
  await expect(refs.first()).toBeVisible();
  await refs.first().click();
  await refs.nth(1).click();
  await settle(page);
  await expect(page.locator("#selected-symbol")).toHaveText("count0");
  await expect(page.locator("#instance-path")).toHaveText("tb");
  await expect(page.locator("#trace-position")).toBeEmpty();
});
