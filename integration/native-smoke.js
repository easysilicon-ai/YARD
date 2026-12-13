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
    editor.revealPositionInCenterIfOutsideViewport({ lineNumber, column });
    editor.render(true);
    const candidates = document.querySelectorAll(
      "#editor .view-line .trackable-signal",
    );
    const target = [...candidates].find((token) => {
      if (token.textContent !== name) return false;
      const box = token.getBoundingClientRect();
      return (
        document.elementFromPoint(
          box.left + box.width / 3,
          box.top + box.height / 2,
        ) === token
      );
    });
    if (!target) return false;
    const rect = target.getBoundingClientRect();
    const clientX = rect.left + rect.width / 3;
    const clientY = rect.top + rect.height / 2;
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
  } else if (test.phase === 1 && !state?.pending) {
    sourceClick("clk", 1);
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
  if (test.phase === 4 && state?.snapshot?.cursor === "9007199254740993") {
    test.exactCursor = state.snapshot.cursor;
    const setting = document.getElementById("setting-source-wave-values");
    test.restoreValueSetting = !setting.checked;
    if (test.restoreValueSetting) setting.click();
    const input = document.getElementById("cursor");
    input.value = "35000";
    input.dispatchEvent(new Event("input"));
    document.getElementById("go-time").click();
    test.phase = 5;
  }
  const sourceWaveValue = document.querySelector(
    '.source-wave-value[data-signal="clk"]',
  )?.textContent;
  const passed =
    test.phase === 5 &&
    state?.snapshot?.cursor === "35000" &&
    sourceWaveValue === "1";
  if (passed && test.restoreValueSetting) {
    document.getElementById("setting-source-wave-values").click();
    test.restoreValueSetting = false;
  }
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
        cursor: test.exactCursor ?? state?.snapshot?.cursor,
        sourceWaveValue,
        sourceSymbol: state?.currentSymbol?.path,
        binding: state?.bindingCache?.get(state?.currentSymbol?.id)?.state,
      },
    })
    .catch(console.error);
})();
