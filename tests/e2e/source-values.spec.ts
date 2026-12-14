import { test, expect, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const annotation = ".source-wave-value";
const toggle = "#setting-source-wave-values";

async function openProject(page: Page, path: string) {
  const manifest = resolve(path);
  await page.request.post("/api/rpc", {
    data: { manifest, action: "session_save", session: null },
  });
  await page.goto(`/?project=${encodeURIComponent(manifest)}`);
  await page.locator("#open").click();
  // Wait for the build and initial waveform load, including a cold Verilator start.
  await expect(page.locator("#open")).toBeEnabled({ timeout: 60000 });
  expect(
    await page.evaluate(() => (window as any).yard.project?.manifest),
  ).toBe(manifest);
}

async function goTo(page: Page, tick: string) {
  await page.locator("#cursor").fill(tick);
  await page.locator("#go-time").click();
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot?.cursor))
    .toBe(tick);
}

async function selectInstance(page: Page, name: string) {
  const button = page.getByRole("button", { name, exact: true });
  if (!(await button.isVisible()))
    await page.locator(".expand").first().click();
  await button.click();
  await expect(page.locator("#instance-path")).toHaveText(`tb.${name}`);
}

test("source values follow the real FST cursor and instance, and align during horizontal scroll", async ({
  page,
}) => {
  await openProject(page, "examples/demo/yard.json");
  await selectInstance(page, "u0");
  await goTo(page, "35000");
  const count = page.locator(`${annotation}[data-signal="count"]`).first();
  await expect(count).toHaveCount(0);
  const measureCaret = () =>
    page.evaluate(() => {
      const { editor } = (window as any).yard;
      editor.setPosition({ lineNumber: 6, column: 3 });
      editor.revealLineInCenterIfOutsideViewport(6);
      editor.focus();
      editor.render(true);
      const point = editor.getScrolledVisiblePosition(editor.getPosition());
      const root = editor.getDomNode().getBoundingClientRect();
      const caret = document
        .querySelector("#editor .cursors-layer > .cursor")!
        .getBoundingClientRect();
      return {
        height: caret.height,
        offset: caret.top - root.top - point.top,
        rowHeight: point.height,
      };
    });
  const normalCaret = await measureCaret();
  expect(normalCaret.height).toBeGreaterThan(0);
  await page.locator("#settings").click();
  await page.locator("#setting-word-wrap").check();
  await page.locator(toggle).check();
  await expect(page.locator("#setting-word-wrap")).toBeDisabled();
  await page.getByRole("button", { name: "完成" }).click();
  await expect(count).toHaveText("0x02");
  const expandedCaret = await measureCaret();
  expect(expandedCaret.rowHeight).toBeGreaterThan(normalCaret.rowHeight);
  expect(expandedCaret.height).toBe(normalCaret.height);
  expect(expandedCaret.offset).toBeCloseTo(normalCaret.offset, 0);
  await page.evaluate(() => {
    const frame = document.querySelector("iframe")!.contentWindow!;
    // Hold a real query across the cursor change to exercise result ordering.
    const hold = (event: MessageEvent) => {
      if (event.data?.action !== "values" || event.data.tick !== "36000")
        return;
      event.stopImmediatePropagation();
      frame.removeEventListener("message", hold, true);
      const captured = {
        data: event.data,
        source: event.source,
        origin: event.origin,
      };
      document.documentElement.dataset.sampleHeld = "true";
      window.addEventListener(
        "release-test-sample",
        () => {
          const layer = document.querySelector(".source-wave-values")!;
          const observer = new MutationObserver(() => {
            if (
              layer.querySelector('[data-signal="count"]')?.textContent ===
              "0x02"
            )
              document.documentElement.dataset.staleSampleShown = "true";
          });
          observer.observe(layer, { childList: true, subtree: true });
          frame.dispatchEvent(new MessageEvent("message", captured));
        },
        { once: true },
      );
    };
    frame.addEventListener("message", hold, true);
  });
  await goTo(page, "36000");
  await expect(page.locator("html")).toHaveAttribute(
    "data-sample-held",
    "true",
  );
  await goTo(page, "45000");
  await expect(count).toHaveText("0x03");
  await page.evaluate(() =>
    window.dispatchEvent(new Event("release-test-sample")),
  );
  await expect(count).toHaveText("0x03");
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-stale-sample-shown",
    "true",
  );
  await goTo(page, "35001");
  await expect(count).toHaveText("0x02");
  await goTo(page, "45000");
  await expect(count).toHaveText("0x03");
  await selectInstance(page, "u1");
  await expect(count).toHaveText("0x009");
  expect(
    await page.evaluate(() => (window as any).yard.snapshot.displayed),
  ).toEqual([]);

  const measure = () =>
    count.evaluate((label) => {
      const { editor } = (window as any).yard;
      const lineNumber = Number((label as HTMLElement).dataset.line);
      const column = Number((label as HTMLElement).dataset.column);
      const point = editor.getScrolledVisiblePosition({ lineNumber, column });
      const root = document.querySelector("#editor")!.getBoundingClientRect();
      const token = [
        ...document.querySelectorAll(".view-line .trackable-signal"),
      ]
        .find(
          (item) =>
            Math.abs(
              item.getBoundingClientRect().left - (root.left + point.left),
            ) < 1 &&
            Math.abs(
              item.getBoundingClientRect().top - (root.top + point.top),
            ) < 8,
        )
        ?.getBoundingClientRect();
      const rect = label.getBoundingClientRect();
      const number = [
        ...document.querySelectorAll("#editor .line-numbers"),
      ].find((n) => n.textContent === String(lineNumber))!;
      return {
        x: rect.left,
        lineNumberError: Math.abs(
          number.getBoundingClientRect().top - root.top - point.top,
        ),
        scroll: editor.getScrollLeft(),
        alignmentError: Math.abs(rect.left - (root.left + point.left)),
        belowToken: token && rect.top >= token.bottom,
        aboveNextLine: rect.bottom <= root.top + point.top + point.height + 1,
      };
    });
  const before = await measure();
  expect(before.lineNumberError).toBeLessThan(1);
  expect(before.alignmentError).toBeLessThan(1);
  expect(before.belowToken).toBe(true);
  expect(before.aboveNextLine).toBe(true);
  await page.setViewportSize({ width: 790, height: 960 });
  await page.evaluate(() => {
    const { editor } = (window as any).yard;
    editor.updateOptions({ scrollBeyondLastColumn: 150 });
    editor.render(true);
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { editor } = (window as any).yard;
        return editor.getScrollWidth() - editor.getLayoutInfo().contentWidth;
      }),
    )
    .toBeGreaterThan(35);
  await page.evaluate(() => {
    const { editor } = (window as any).yard;
    editor.setScrollLeft(35);
  });
  await expect.poll(async () => (await measure()).x).toBeLessThan(before.x);
  const after = await measure();
  expect(after.alignmentError).toBeLessThan(1);
  expect(after.x).toBeCloseTo(before.x - after.scroll, 0);

  // Clicking the source token in its upper band still uses Monaco hit testing.
  const point = await count.evaluate((label) => {
    const rect = label.getBoundingClientRect();
    return { x: rect.left + 4, y: rect.top - 9 };
  });
  await page.mouse.click(point.x, point.y);
  await expect(page.locator("#selected-symbol")).toHaveText("count");
  await page.reload();
  await page.locator("#settings").click();
  await expect(page.locator(toggle)).toBeChecked();
  await page.locator(toggle).uncheck();
  await expect(page.locator("#setting-word-wrap")).toBeChecked();
  await expect(page.locator("#setting-word-wrap")).toBeEnabled();
  await expect(page.locator(annotation)).toHaveCount(0);
});

test("X toggles source values only when the source text has focus", async ({
  page,
}) => {
  await openProject(page, "examples/demo/yard.json");
  await selectInstance(page, "u0");
  await goTo(page, "35000");
  const count = page.locator(`${annotation}[data-signal="count"]`).first();
  const focusSource = () =>
    page.evaluate(() => (window as any).yard.editor.focus());
  await expect(count).toHaveCount(0);

  await focusSource();
  await page.keyboard.press("x");
  await expect(count).toHaveText("0x02");
  await page.locator("#settings").click();
  await expect(page.locator(toggle)).toBeChecked();
  await page.getByRole("button", { name: "完成" }).click();

  await focusSource();
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find", exact: true });
  await expect(find).toBeFocused();
  await find.fill("");
  await find.press("x");
  await expect(find).toHaveValue("x");
  await expect(count).toHaveText("0x02");
  await find.press("Escape");

  const search = page.locator("#search");
  await search.press("x");
  await expect(search).toHaveValue("x");
  await expect(count).toHaveText("0x02");
  await focusSource();
  await page.keyboard.press("x");
  await expect(count).toHaveCount(0);
  await page.reload();
  await page.locator("#settings").click();
  await expect(page.locator(toggle)).not.toBeChecked();
});

test("source values preserve X/Z and exact ticks for selected unpacked elements", async ({
  page,
}, testInfo) => {
  const path = testInfo.outputPath("source-values.vcd");
  await mkdir(dirname(path), { recursive: true });
  const matrixElements = [0, 1, 2, 3]
    .map((row) =>
      [-1, 0, 1].map(
        (col) => `$var wire 8 m${row}${col + 1} matrix[${row}][${col}] $end`,
      ),
    )
    .flat()
    .join("\n");
  await writeFile(
    path,
    `$timescale 1 ps $end
$scope module array_trace_top $end
$var wire 8 d5 data[5] $end
$var wire 8 ! data[6] $end
$var wire 8 " data[7] $end
$var wire 8 d8 data[8] $end
$var wire 1 flag3 flag[3] $end
${matrixElements}
$scope module dut $end
$var wire 8 ( values[9] $end
$var wire 8 v10 values[10] $end
$var wire 8 ) values[11] $end
$var wire 8 v12 values[12] $end
$upscope $end
$upscope $end
$enddefinitions $end
#2
b11110000 !
b10xz0011 "
b10100101 m20
b00001111 m22
b00011001 (
b00010001 )
zflag3
#9007199254740992
b11001100 "
#9007199254740993
b10000001 "
`,
  );
  await openProject(page, "examples/array_trace/yard.json");
  await page.locator("#settings").click();
  await page.locator(toggle).check();
  await page.getByRole("button", { name: "完成" }).click();
  await page.locator("#wave-path").fill(path);
  await page.locator("#load-wave").click();
  await expect(page.locator("#notice")).toContainText("路径映射可用");
  await expect(page.locator("#wave-state")).toContainText("3 匹配");
  await page.evaluate(() => {
    const { editor } = (window as any).yard;
    const line = editor
      .getModel()
      .findMatches("assign whole", false, false, false, null, false)[0]
      .range.startLineNumber;
    editor.revealLineInCenter(line);
  });

  const data = page.locator(`${annotation}[data-signal="data"]`);
  const matrix = page.locator(`${annotation}[data-signal="matrix"]`);
  await goTo(page, "1");
  await expect(data).toHaveCount(0);
  await goTo(page, "2");
  const dataElement = data.filter({ hasText: /^0/ });
  await expect(dataElement).toHaveText(["0b10XZ0011", "0b10XZ0011"]);
  await expect(matrix).toHaveText(["0xA5", "0x0F"]);
  // Wellen stores the one-bit VCD leaf as an indexed variable rather than an array scope.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const frame = document.querySelector("iframe")!.contentWindow!;
            const id = -1;
            const receive = (event: MessageEvent) => {
              if (event.source !== frame || event.data?.id !== id) return;
              window.removeEventListener("message", receive);
              resolve(event.data.value);
            };
            window.addEventListener("message", receive);
            frame.postMessage(
              {
                yard: 1,
                id,
                action: "values",
                tick: "2",
                paths: [["array_trace_top", "flag[3]"]],
              },
              location.origin,
            );
          }),
      ),
    )
    .toEqual([{ value: "Z" }]);
  await goTo(page, "9007199254740992");
  await expect(dataElement).toHaveText(["0xCC", "0xCC"]);
  await goTo(page, "9007199254740993");
  await expect(dataElement).toHaveText(["0x81", "0x81"]);
  await page.locator(".expand").first().click();
  await page.getByRole("button", { name: "dut", exact: true }).click();
  await expect(page.locator("#instance-path")).toHaveText(
    "array_trace_top.dut",
  );
  await expect(page.locator(`${annotation}[data-signal="values"]`)).toHaveText([
    "0x11",
    "0x19",
  ]);
  await expect(data).toHaveCount(0);
});

test("source samples packed bits and slices, including packed bits of unpacked elements", async ({
  page,
}, testInfo) => {
  const root = testInfo.outputPath();
  await mkdir(root, { recursive: true });
  const manifest = resolve(root, "yard.json");
  await writeFile(
    manifest,
    JSON.stringify({
      schema: 1,
      top: "packed_preview",
      sources: ["packed.sv"],
      verilator: resolve("../verilator/bin/verilator"),
      waveform: "packed.vcd",
    }),
  );
  await writeFile(
    resolve(root, "packed.sv"),
    [
      "`timescale 1ns/1ps",
      "module packed_preview(input wire [2:5] bus, input wire [7:4] lanes [1:2],",
      "  output wire bit_a, output wire [1:0] slice_a, output wire bit_b);",
      "  assign bit_a = bus[2];",
      "  assign slice_a = bus[2+2-1:4];",
      "  assign bit_b = lanes[2][6];",
      "endmodule",
    ].join("\n"),
  );
  await writeFile(
    resolve(root, "packed.vcd"),
    [
      "$timescale 1 ps $end",
      "$scope module packed_preview $end",
      "$var wire 4 b bus [2:5] $end",
      "$var wire 4 a lanes[1] [7:4] $end",
      "$var wire 4 c lanes[2] [7:4] $end",
      "$upscope $end",
      "$enddefinitions $end",
      "#0",
      "b1xz0 b",
      "b1111 a",
      "b0010 c",
      "#10",
    ].join("\n") + "\n",
  );
  await openProject(page, manifest);
  await page.evaluate(() => (window as any).yard.editor.focus());
  await page.keyboard.press("x");
  await goTo(page, "5");
  await expect(
    page.locator(`${annotation}[data-signal="bus"][data-line="4"]`),
  ).toHaveText("[2]=1");
  await expect(
    page.locator(`${annotation}[data-signal="bus"][data-line="5"]`),
  ).toHaveText("[3:4]=0bXZ");
  await expect(
    page.locator(`${annotation}[data-signal="lanes"][data-line="6"]`),
  ).toHaveText("[2][6]=0");
});

test("generated array previews use real nested branches and prioritize the focused waveform element", async ({
  page,
}, testInfo) => {
  const root = testInfo.outputPath();
  await mkdir(root, { recursive: true });
  const manifest = resolve(root, "yard.json");
  await writeFile(
    manifest,
    JSON.stringify({
      schema: 1,
      top: "preview",
      sources: ["preview.sv"],
      verilator: resolve("../verilator/bin/verilator"),
      waveform: "preview.vcd",
    }),
  );
  await writeFile(
    resolve(root, "preview.sv"),
    `// Generate preview integration fixture.
` +
      "`timescale 1ns/1ps\n" +
      `module preview(
  input wire [7:0] data [1:2][4:5],
  input wire [7:0] other [1:2], input wire [7:0] sparse [1:2], input wire [1:2] mask,
  input wire [7:0] separate [0:1],
  input wire [1:0] packed_rows [0:1],
  input wire runtime_index,
  output wire [7:0] result [1:2][4:5],
  output wire [7:0] alternate [0:1],
  output reg [1:0] loop_result,
  output wire [7:0] dynamic_value
);
  genvar i, j;
  for (i = 1; i <= 2; i++) begin : outer
    for (j = 4; j <= 5; j++) begin : inner
      assign result[i][j] = data[i][j] ^ other[i] ^ sparse[i] ^ {8{mask[i]}};
    end
  end
  for (i = 0; i < 2; i++) begin : independent
    assign alternate[i] = separate[i];
  end
  assign dynamic_value = separate[runtime_index];
  integer jj;
  for (genvar lane = 1; lane <= 2; lane++) begin : loop_lanes
    always @(*) begin
      loop_result[lane-1] = 0;
      for (jj = lane-1; jj >= 0; jj=jj-1) begin
        loop_result[lane-1] = packed_rows[lane-1][jj] & separate[jj][0];
      end
    end
  end
endmodule
`,
  );
  const dumped = [
    ["data[1][4]", "11"],
    ["data[1][5]", "12"],
    ["data[2][4]", "21"],
    ["data[2][5]", "22"],
    ["other[1]", "31"],
    ["other[2]", "32"],
    ["sparse[1]", "55"],
    ["separate[0]", "40"],
    ["separate[1]", "41"],
  ];
  await writeFile(
    resolve(root, "preview.vcd"),
    [
      "$timescale 1 ps $end",
      "$scope module preview $end",
      ...dumped.map(([path], id) => `$var wire 8 s${id} ${path} $end`),
      "$var wire 2 p0 packed_rows[0] $end",
      "$var wire 2 p1 packed_rows[1] $end",
      "$var wire 2 m mask [1:2] $end",
      "$var integer 32 jj jj $end",
      "$upscope $end",
      "$enddefinitions $end",
      "#0",
      ...dumped.map(
        ([, hex], id) => `b${parseInt(hex, 16).toString(2)} s${id}`,
      ),
      "b01 p0",
      "b10 p1",
      "b10 m",
      "b11111111111111111111111111111111 jj",
      "#10",
    ].join("\n") + "\n",
  );
  await openProject(page, manifest);
  await expect(page.locator("#wave-state")).toContainText("7 匹配");
  await page.evaluate(() => {
    const { editor } = (window as any).yard;
    editor.focus();
  });
  await page.keyboard.press("x");
  await page.evaluate(() => (window as any).yard.editor.revealLineInCenter(17));
  await goTo(page, "5");
  const data = page.locator(`${annotation}[data-signal="data"]`);
  const other = page.locator(`${annotation}[data-signal="other"]`);
  const sparse = page.locator(
    `${annotation}[data-signal="sparse"][data-line="17"]`,
  );
  const mask = page.locator(
    `${annotation}[data-signal="mask"][data-line="17"]`,
  );
  const separate = page
    .locator(`${annotation}[data-signal="separate"]`)
    .filter({ hasText: /^[[]/ });
  await expect(data).toHaveText("[1][4]=0x11");
  await expect(data).toHaveAttribute("aria-label", /i=1, j=4/);
  await expect(other).toHaveText("[1]=0x31");
  await expect(sparse).toHaveText("[1]=0x55");
  await expect(mask).toHaveText("[1]=1");
  await expect(separate).toHaveText("[0]=0x40");
  await page.evaluate(() => (window as any).yard.editor.revealLineInCenter(29));
  const packedRows = page.locator(`${annotation}[data-signal="packed_rows"]`);
  const loopInput = page
    .locator(`${annotation}[data-signal="separate"]`)
    .filter({ hasText: /^≈/ });
  await expect(packedRows).toHaveText("≈[0][0]=1");
  await expect(loopInput).toHaveText("≈[0][0]=0");
  await expect(packedRows).toHaveAttribute("aria-label", /首轮预览 \(jj=0\)/);
  await expect(
    page.locator(`${annotation}[data-signal="jj"][data-line="24"]`),
  ).toHaveText("0xFFFFFFFF");
  await expect(
    page.locator(`${annotation}[data-signal="jj"]:not([data-line="24"])`),
  ).toHaveCount(0);
  await page.evaluate(() => (window as any).yard.editor.revealLineInCenter(17));
  await page.locator('[data-symbol="data"]').click();
  await page.locator("#add-wave").click();
  await expect(page.locator("#notice")).toContainText("加入 4 个波形信号");
  await page.evaluate(() => (window as any).yard.editor.revealLineInCenter(17));
  await expect(data).toHaveText(
    "[1][4]=0x11 · [1][5]=0x12 · [2][4]=0x21 · [2][5]=0x22",
  );
  const viewport = () =>
    page.evaluate(() => {
      const { editor } = (window as any).yard;
      return [
        editor.getScrollTop(),
        editor.getScrollLeft(),
        editor.getPosition(),
      ];
    });
  const before = await viewport();
  const canvas = page.frameLocator("iframe").locator("canvas");
  await canvas.click({ position: { x: 55, y: 84 + 3 * 19 } });
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).yard.snapshot.selected?.join(".")),
    )
    .toBe("preview.data.[2].[5]");
  // The focused element updates the previews in place without scrolling.
  await page.waitForFunction(() => (window as any).yard.pending === 0);
  expect(await viewport()).toEqual(before);
  await expect(page.locator("#selected-symbol")).toHaveText("data");
  await expect(data).toHaveText(
    "[2][5]=0x22 · [1][4]=0x11 · [1][5]=0x12 · [2][4]=0x21",
  );
  await expect(other).toHaveText("[2]=0x32");
  await expect(sparse).toHaveCount(0);
  await expect(mask).toHaveText("[2]=0");
  await data.hover();
  await expect(page.locator(".source-wave-tooltip")).toContainText(
    "data[2][5] = 0x22 (i=2, j=5)",
  );
  await expect(page.locator(".source-wave-tooltip")).toContainText(
    "data[2][4] = 0x21",
  );
  await page.mouse.move(1, 1);
  await expect(page.locator(".source-wave-tooltip")).toHaveCount(0);
  await expect(separate).toHaveText("[0]=0x40");

  // Selecting a nested generate instance constrains its own loop only.
  await page.locator(".expand").first().click();
  const outer = page.locator(".tree-row").filter({
    has: page.getByRole("button", { name: "outer[2]", exact: true }),
  });
  await outer.locator(".expand").click();
  await page.getByRole("button", { name: "inner[5]", exact: true }).click();
  await expect(page.locator("#instance-path")).toHaveText(
    "preview.outer[2].inner[5]",
  );
  await page.evaluate(() => (window as any).yard.editor.revealLineInCenter(17));
  await expect(data).toHaveText("[2][5]=0x22");
  await expect(other).toHaveText("[2]=0x32");
  await expect(separate).toHaveText("[0]=0x40");
});

test("cursor indexing uses the current sampled address, rejects X/Z and updates after reload", async ({
  page,
}, testInfo) => {
  const root = testInfo.outputPath();
  await mkdir(root, { recursive: true });
  const manifest = resolve(root, "yard.json");
  await writeFile(
    manifest,
    JSON.stringify({
      schema: 1,
      top: "sample_addr",
      sources: ["sample.sv"],
      verilator: resolve("../verilator/bin/verilator"),
      waveform: "sample.vcd",
      flags: ["-Wno-fatal"],
    }),
  );
  await writeFile(
    resolve(root, "sample.sv"),
    [
      "module sample_addr(input logic [7:0] data [5:7], input logic [1:0] addr,",
      "  input logic [7:0] bus, input logic signed [2:0] index, input logic [3:0] neg [-2:1],",
      "  output logic [7:0] result, output logic [1:0] pair,output logic [3:0] low);",
      "  assign result = data /* selected */ [5 + addr];",
      "  assign pair = bus[addr * 2 +: 2];",
      "  assign low = neg[index];",
      "endmodule",
    ].join("\n"),
  );
  const vcd = (value: string) =>
    [
      "$timescale 1 ps $end",
      "$scope module sample_addr $end",
      "$var wire 8 a data[5] $end",
      "$var wire 8 b data[6] $end",
      "$var wire 8 c data[7] $end",
      "$var wire 2 i addr $end",
      "$var wire 8 w bus $end",
      "$var wire 3 s index $end",
      "$var wire 4 x neg[-2] $end",
      "$var wire 4 y neg[-1] $end",
      "$var wire 4 z neg[0] $end",
      "$var wire 4 k neg[1] $end",
      "$upscope $end",
      "$enddefinitions $end",
      "#0",
      "b01010101 a",
      "b" + value + " b",
      "b11110000 c",
      "b11000110 w",
      "b01 i",
      "b111 s",
      "b1010 y",
      "b1011 x",
      "#5",
      "b10 i",
      "b110 s",
      "#10",
      "bx1 i",
      "bzzz s",
      "#15",
      "b11 i",
      "#20",
      "b00 i",
      "#25",
      "",
    ].join("\n");
  await writeFile(resolve(root, "sample.vcd"), vcd("11001100"));
  await openProject(page, manifest);
  await page.evaluate(() => (window as any).yard.editor.focus());
  await page.keyboard.press("x");
  const data = page.locator(annotation + '[data-signal="data"][data-line="4"]');
  const pair = page.locator(annotation + '[data-signal="bus"][data-line="5"]');
  const neg = page.locator(annotation + '[data-signal="neg"][data-line="6"]');
  await goTo(page, "1");
  await expect(data).toHaveText("[6]=0xCC");
  await expect(pair).toHaveText("[3:2]=0x1");
  await expect(neg).toHaveText("[-1]=0xA");
  await goTo(page, "5");
  await expect(data).toHaveText("[7]=0xF0");
  await expect(pair).toHaveText("[5:4]=0x0");
  await expect(neg).toHaveText("[-2]=0xB");
  await goTo(page, "10");
  await expect(
    page.locator(annotation + '[data-signal="addr"][data-line="4"]'),
  ).toHaveText("0bX1");
  await expect(data).toHaveCount(0);
  await expect(pair).toHaveCount(0);
  await expect(neg).toHaveCount(0);
  await goTo(page, "15");
  await expect(pair).toHaveText("[7:6]=0x3");
  await expect(data).toHaveCount(0);
  await goTo(page, "20");
  await expect(data).toHaveText("[5]=0x55");
  await writeFile(resolve(root, "next.vcd"), vcd("10011001"));
  await page.locator("#wave-path").fill(resolve(root, "next.vcd"));
  await page.locator("#load-wave").click();
  await page.waitForFunction(
    () =>
      (window as any).yard.waveIdentity?.path.endsWith("next.vcd") &&
      !(window as any).yard.pending,
  );
  await goTo(page, "1");
  await expect(data).toHaveText("[6]=0x99");
  await page.locator("#cursor").fill("18446744073709551616");
  await page.locator("#go-time").click();
  await expect(page.locator("#notice")).toContainText("64 位");
  await goTo(page, "5");
  await expect(data).toHaveText("[7]=0xF0");
  const bad = resolve(root, "mismatch.vcd");
  await writeFile(bad, vcd("10011001"));
  await writeFile(
    bad + ".yard.json",
    JSON.stringify({ buildId: "other", waveHash: "other" }),
  );
  await page.locator("#wave-path").fill(bad);
  await page.locator("#load-wave").click();
  await expect(page.locator("#wave-state")).toContainText("mismatch");
  await goTo(page, "1");
  await expect(page.locator(annotation)).toHaveCount(0);
});

test("packed dimensions, macros, indexed slices and generated arithmetic use declared bounds", async ({
  page,
}, testInfo) => {
  const root = testInfo.outputPath();
  await mkdir(root, { recursive: true });
  const manifest = resolve(root, "yard.json");
  await writeFile(
    manifest,
    JSON.stringify({
      schema: 1,
      top: "shape",
      sources: ["shape.sv"],
      verilator: resolve("../verilator/bin/verilator"),
      waveform: "shape.vcd",
      flags: ["-Wno-fatal"],
    }),
  );
  await writeFile(
    resolve(root, "shape.sv"),
    [
      "`define FACTOR 4",
      "module shape(input logic [0:1][4:7] lanes, input logic [7:0] vec,",
      "  input logic [1:0] rows [0:1],output logic [3:0] out [0:1],",
      "  output logic [1:0] bits, output logic [3:0] more);",
      "  localparam int W = 4;",
      "  for (genvar i=0;i<2;i++) begin",
      "    assign out[i] = lanes[i] ^ vec[(i+1)*W-1 -: W];",
      "    assign bits[i] = lanes[i][4+i] ^ vec[i*`FACTOR];",
      "  end",
      "  for (genvar j=0;j<4;j++) begin: named",
      "    assign more[j] = rows[j%2][j>>1];",
      "  end",
      "endmodule",
    ].join("\n"),
  );
  await writeFile(
    resolve(root, "shape.vcd"),
    [
      "$timescale 1 ps $end",
      "$scope module shape $end",
      "$var wire 8 a lanes [7:0] $end",
      "$var wire 8 b vec [7:0] $end",
      "$var wire 2 c rows[0] $end",
      "$var wire 2 d rows[1] $end",
      "$upscope $end",
      "$enddefinitions $end",
      "#0",
      "b10100011 a",
      "b10111100 b",
      "b10 c",
      "b01 d",
      "#20",
      "",
    ].join("\n"),
  );
  await openProject(page, manifest);
  await page.evaluate(() => (window as any).yard.editor.focus());
  await page.keyboard.press("x");
  const value = (name: string, line: number) =>
    page.locator(annotation + `[data-signal="${name}"][data-line="${line}"]`);
  await goTo(page, "1");
  await expect(value("lanes", 7)).toHaveText("[0]=0xA");
  await expect(value("vec", 7)).toHaveText("[3:0]=0xC");
  await expect(value("lanes", 8)).toHaveText("[0][4]=1");
  await expect(value("vec", 8)).toHaveText("[0]=0");
  await expect(value("rows", 11)).toHaveText("[0][0]=0");
  await page.locator('[data-symbol="rows"]').click();
  await page.locator("#add-wave").click();
  await expect(page.locator("#notice")).toContainText("加入 2 个波形信号");
  await page
    .frameLocator("iframe")
    .locator("canvas")
    .click({ position: { x: 55, y: 103 } });
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.snapshot.selected))
    .toEqual(["shape", "rows", "[1]"]);
  await expect(page.locator("#selected-symbol")).toHaveText("rows");
  await expect(value("rows", 11)).toHaveText("[1][0]=1 · [0][0]=0");
  await page.locator(".expand").first().click();
  await page.getByRole("button", { name: "genblk1[1]", exact: true }).click();
  await expect(value("lanes", 7)).toHaveText("[1]=0x3");
  await expect(value("vec", 7)).toHaveText("[7:4]=0xB");
  await expect(value("lanes", 8)).toHaveText("[1][5]=0");
  await expect(value("vec", 8)).toHaveText("[4]=1");
  await page.getByRole("button", { name: "named[3]", exact: true }).click();
  await expect(value("rows", 11)).toHaveText("[1][1]=0");
  await expect(value("rows", 11)).toHaveAttribute("aria-label", /j=3/);
});

test("generate locals and escaped names follow the selected instance in a real FST", async ({
  page,
}) => {
  await openProject(page, "examples/demo/yard.json");
  await goTo(page, "35000");
  await page.evaluate(() => {
    const { editor } = (window as any).yard;
    editor.setPosition({ lineNumber: 14, column: 30 });
    editor.revealLineInCenter(14);
    editor.focus();
  });
  await page.keyboard.press("x");
  const local = page.locator(
    annotation + '[data-signal="value"][data-line="14"]',
  );
  await expect(local).toHaveText("0x02");
  await expect(local).toHaveAttribute(
    "aria-label",
    /lanes\[0\]\.value @ 35000/,
  );
  await expect(
    page.locator(annotation + '[data-signal="status.ready"][data-line="9"]'),
  ).toHaveText("0x02");
  await selectInstance(page, "lanes[1]");
  await expect(local).toHaveText("0x04");
  await expect(local).toHaveAttribute(
    "aria-label",
    /lanes\[1\]\.value @ 35000/,
  );
  const pos = await local.evaluate((n) => ({
    x: n.getBoundingClientRect().left + 3,
    y: n.getBoundingClientRect().top - 9,
  }));
  await page.mouse.click(pos.x, pos.y);
  await expect
    .poll(() => page.evaluate(() => (window as any).yard.currentSymbol?.path))
    .toEqual(["tb", "lanes[1]", "value"]);
  await expect(
    page.locator(".view-line .selected-symbol-highlight").first(),
  ).toHaveText("value");
  await selectInstance(page, "lanes[0]");
  await expect(local).toHaveText("0x02");
  await page.locator("#trace-tab").click();
  await selectInstance(page, "lanes[1]");
  await expect(local).toHaveText("0x04");
});
