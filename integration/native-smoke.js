(() => {
  const state = window.yard;
  const test = (window.__yardSmoke ??= { phase: 0, started: Date.now() });
  const loaded = state?.snapshot?.loaded;
  const sourceClick = (name, detail) => {
    const editor = state?.editor;
    const model = editor?.getModel();
    if (!model) return false;
    let lineNumber = 0;
    let column = 0;
    for (let line = 1; line <= model.getLineCount(); line++) {
      const content = model.getLineContent(line);
      const match = content.indexOf(name);
      if (match >= 0) {
        lineNumber = line;
        column = match + 1;
        break;
      }
    }
    if (!lineNumber) return false;
    editor.revealPositionInCenter({ lineNumber, column });
    const point = editor.getScrolledVisiblePosition({ lineNumber, column });
    const rect = document.getElementById("editor")?.getBoundingClientRect();
    if (!point || !rect) return false;
    const clientX = rect.x + point.left + 3;
    const clientY = rect.y + point.top + 8;
    const target = document.elementFromPoint(clientX, clientY);
    if (!target) return false;
    target.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        buttons: 1,
        clientX,
        clientY,
        detail,
      }),
    );
    target.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        clientX,
        clientY,
        detail,
      }),
    );
    return true;
  };
  if (loaded && test.phase === 0) {
    test.expected = JSON.stringify([...state.currentInstance.path, "clk"]);
    if (sourceClick("clk", 1)) test.phase = 1;
  } else if (
    test.phase === 1 &&
    state?.currentSymbol?.name === "clk" &&
    !document.getElementById("trace-driver").disabled &&
    !document.getElementById("trace-load").disabled
  ) {
    test.sourceClick = true;
    if (sourceClick("clk", 1) && sourceClick("clk", 2)) test.phase = 2;
  } else if (
    test.phase === 2 &&
    document
      .getElementById("trace-position")
      ?.textContent?.startsWith("Driver ") &&
    !document.getElementById("trace-driver").disabled &&
    !document.getElementById("trace-load").disabled
  ) {
    test.sourceDoubleClick = true;
    document.getElementById("add-wave").click();
    test.phase = 3;
  } else if (
    test.phase === 3 &&
    state?.snapshot?.displayed?.some(
      (s) => JSON.stringify(s.path) === test.expected,
    )
  ) {
    const input = document.getElementById("cursor");
    input.value = "9007199254740993";
    input.dispatchEvent(new Event("input"));
    document.getElementById("go-time").click();
    test.phase = 4;
  }
  const passed =
    test.phase === 4 &&
    test.sourceClick &&
    test.sourceDoubleClick &&
    state?.snapshot?.cursor === "9007199254740993";
  let health = null;
  try {
    health = document.querySelector("iframe")?.contentWindow?.yardHealth;
  } catch {}
  window.__TAURI_INTERNALS__
    .invoke("yard_smoke_report", {
      report: {
        stage: passed
          ? "passed"
          : Date.now() - test.started > 110000
            ? "failed"
            : "running",
        native: true,
        url: location.href,
        origin: location.origin,
        phase: test.phase,
        notice: document.getElementById("notice")?.textContent,
        health,
        buildId: state?.project?.buildId,
        project: state?.project?.name,
        adapter: state?.project?.adapter,
        source: state?.currentFile,
        sourceLine: state?.editor?.getPosition()?.lineNumber,
        sourceClick: test.sourceClick ?? false,
        sourceDoubleClick: test.sourceDoubleClick ?? false,
        driverEnabled: !document.getElementById("trace-driver")?.disabled,
        loadsEnabled: !document.getElementById("trace-load")?.disabled,
        tracePosition: document.getElementById("trace-position")?.textContent,
        waveform: state?.waveIdentity,
        loaded,
        selected: state?.snapshot?.selected,
        displayed: state?.snapshot?.displayed,
        cursor: state?.snapshot?.cursor,
        sourceSymbol: state?.currentSymbol?.path,
        binding: state?.bindings?.bindings[state?.currentSymbol?.id]?.state,
      },
    })
    .catch(console.error);
})();
