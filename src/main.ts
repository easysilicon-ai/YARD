import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
// editor.api.js is the bare editor; load only the contributions Yard uses.
import "monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution.js";
import "monaco-editor/esm/vs/editor/contrib/find/browser/findController.js";
import "monaco-editor/esm/vs/editor/contrib/contextmenu/browser/contextmenu.js";
import "monaco-editor/esm/vs/editor/contrib/folding/browser/folding.js";
import "monaco-editor/esm/vs/editor/contrib/bracketMatching/browser/bracketMatching.js";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import { JobCancelled, rpc as requestRpc, runJob, waveURL } from "./api";
import {
  DEFAULT_SETTINGS,
  applyDocumentTheme,
  defaultBgFor,
  loadSettings,
  normalizeSettings,
  saveSettings,
  surferThemeFor,
  type ThemeId,
  type YardSettings,
} from "./settings";
import { Waveform } from "./waveform";
import { SourceWaveValues, type SourceValueSpan } from "./source-values";
import { SourceGenerate, type GenerateScope } from "./source-generate";
import { fixedArrayIndices } from "./source-index";
import {
  SourceTargets,
  sourceArraySelection,
  waveformArrayIndices as arrayIndices,
  type TrackableSpan,
} from "./source-targets";
import type {
  Project,
  Instance,
  Span,
  SymbolInfo,
  Snapshot,
  WaveIdentity,
  Binding,
  BindingSummary,
  Diagnostics,
  Page,
  ParentConnection,
} from "./types";
import "./style.css";
(self as any).MonacoEnvironment = { getWorker: () => new EditorWorker() };
monaco.languages.register({ id: "systemverilog" });
monaco.languages.setMonarchTokensProvider("systemverilog", {
  keywords: [
    "module",
    "endmodule",
    "interface",
    "endinterface",
    "package",
    "endpackage",
    "class",
    "endclass",
    "logic",
    "wire",
    "reg",
    "bit",
    "int",
    "input",
    "output",
    "inout",
    "parameter",
    "localparam",
    "generate",
    "endgenerate",
    "genvar",
    "always",
    "always_ff",
    "always_comb",
    "assign",
    "begin",
    "end",
    "if",
    "else",
    "case",
    "endcase",
    "for",
    "initial",
    "posedge",
    "negedge",
    "function",
    "endfunction",
    "task",
    "endtask",
    "typedef",
    "struct",
  ],
  tokenizer: {
    root: [
      [/\/\/.*$/, "comment"],
      [/\/\*/, "comment", "@comment"],
      [/"([^"\\]|\\.)*"/, "string"],
      [/`[\w]+/, "keyword"],
      [/\$[\w]+/, "type.identifier"],
      [/\d+'[sS]?[bBoOdDhH][\da-fA-FxXzZ_]+|\d+/, "number"],
      [
        /[a-zA-Z_$][\w$]*/,
        { cases: { "@keywords": "keyword", "@default": "identifier" } },
      ],
    ],
    comment: [
      [/[^*]+/, "comment"],
      [/\*\//, "comment", "@pop"],
      [/\*/, "comment"],
    ],
  },
});
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
let settings: YardSettings = loadSettings();
let sourceValues: SourceWaveValues<TrackableSpan> | undefined;
applyDocumentTheme(settings);
$("app").innerHTML =
  `<header class="topbar"><div class="brand" title="Yard · HDL Debug Workbench"><b>Y</b><strong>YARD</strong></div><input id="manifest" aria-label="项目配置路径" placeholder="yard.json 或 design.sqlite 路径" value="examples/demo/yard.json"><button id="open" class="primary">打开/索引</button><button id="rebuild">重新索引</button><button id="simulate">编译仿真</button><div id="job-progress" hidden><progress id="progress" max="100" value="0"></progress><span id="progress-text"></span><button id="cancel-job">取消</button></div><span class="topbar-sep" aria-hidden="true"></span><button id="diagnostics">诊断</button><button id="save">保存</button><button id="settings" title="外观与编辑器设置 (Ctrl/Cmd+,)" aria-label="设置">⚙</button></header>
<div class="workspace"><aside><div class="panel-title">HIERARCHY <span id="instance-count"></span></div><div class="search-row"><select id="search-mode" aria-label="搜索范围"><option value="instance">实例</option><option value="signal">信号</option></select><input id="search" placeholder="搜索实例… (tb.u0, *fifo*)" aria-label="搜索实例或信号"></div><div id="tree"></div><div id="sidebar-split-resizer" class="pane-resizer horizontal" role="separator" aria-label="调整层级与信号列表高度" aria-orientation="horizontal" tabindex="0" title="拖动调整层级与信号列表高度；双击恢复默认"></div><div class="panel-title symbols-title">SIGNALS <span id="symbol-count"></span></div><div class="symbol-tools"><input id="symbol-filter" placeholder="过滤信号 (* ?)" aria-label="过滤当前实例信号"><button id="ports-only" aria-pressed="false" title="只显示端口">端口</button><button id="add-visible" title="把列表中已匹配波形的信号全部加入波形">→波形</button></div><div id="symbols"></div></aside><div id="sidebar-resizer" class="pane-resizer vertical" role="separator" aria-label="调整层级窗格宽度" aria-orientation="vertical" tabindex="0" title="拖动调整层级窗格宽度；双击恢复默认"></div>
<main><div class="sourcebar"><span id="context"><strong id="instance-path">—</strong><span id="parameters"></span><select id="instance-options" aria-label="源码实例上下文" hidden></select></span><button id="back" title="后退 (Alt+←)">←</button><button id="forward" title="前进 (Alt+→)">→</button><select id="files" aria-label="源码文件"></select><button id="definition">定义</button><button id="parent-connection" disabled title="向上一级（Alt+U）：端口跳到实际连接，其他情况跳到当前实例的例化位置">↑上层</button><span class="source-trace-tools"><button id="trace-driver" disabled title="跳到第一个 Driver（Alt+D）；也可在源码中双击信号">Driver</button><button id="trace-load" disabled title="跳到第一个 Load（Alt+L）">Loads</button><button id="trace-previous" disabled aria-label="上一个追踪位置" title="上一个追踪位置">↑</button><button id="trace-next" disabled aria-label="下一个追踪位置" title="下一个追踪位置">↓</button><span id="trace-position"></span></span><button id="add-wave" class="primary compact" disabled title="加入波形（Alt+W）">＋波形</button></div><section id="source"><div id="editor"></div></section>
<div id="source-resizer" class="pane-resizer horizontal" role="separator" aria-label="调整源码窗格高度" aria-orientation="horizontal" tabindex="0" title="拖动调整源码窗格高度；双击恢复默认"></div><section id="lower-pane"><div class="sheet-tabs"><button id="wave-tab" class="active">WAVEFORM <span id="wave-state">等待波形</span></button><button id="trace-tab">TRACE</button><div id="wave-controls" class="wavebar"><input id="wave-path" aria-label="波形路径" placeholder="FST / VCD 路径"><button id="load-wave" title="加载 / 重载波形">重载</button><input id="cursor" aria-label="时间 tick" placeholder="tick"><button id="go-time">定位</button></div></div><div id="wave-sheet" class="sheet"><div id="wave-container"></div></div><div id="trace-sheet" class="sheet" hidden><div id="inspector"><div class="trace-summary"><strong id="selected-symbol">选择源码或左侧信号</strong><span id="symbol-detail"></span><div class="trace-actions"><button id="drivers" disabled title="按深度展开驱动依赖图">Driver 依赖图</button><button id="loads" disabled title="按深度展开使用依赖图">Loads 依赖图</button><label>深度 <input id="trace-depth" type="number" min="1" max="32" value="6"></label><label><input id="trace-controls" type="checkbox" checked> 控制依赖</label><button id="trace-add-waves" disabled title="把追踪结果中已匹配的信号全部加入波形">全部加入波形</button></div></div><div class="trace-content"><div id="trace-results"><p class="trace-empty">选中信号后，点击上方 Driver 或 Loads 查看可跳转位置。</p></div><div class="trace-secondary"><div id="calls"></div><div id="references"></div></div></div></div></div></section></main></div>
<footer><span id="project-status">NO PROJECT</span><span id="notice" role="status">打开项目，建立源码与波形的关联。</span><span id="time-status">时间单位随波形</span><span class="hint" title="源码：单击选中 · 双击 Driver · Alt+D/L/W/U · X 切换游标值 · Alt+←/→ 历史 · Alt+/-/= 字号&#10;波形：单击名称同步源码 · 双击波形边沿跳到该信号的 Driver · Ctrl/Cmd+, 设置">⌨ 快捷键</span></footer>
<dialog id="diagnostic-dialog"><form method="dialog"><div class="dialog-title"><strong>环境与工程诊断</strong><button aria-label="关闭">×</button></div><div id="diagnostic-platform"></div><div id="diagnostic-list"></div><div id="diagnostic-logs"></div></form></dialog>
<dialog id="settings-dialog"><form method="dialog"><div class="dialog-title"><strong>界面与编辑器设置</strong><button aria-label="关闭设置">×</button></div><div class="settings-body">
<div class="settings-group"><h4>外观与配色</h4>
<div class="settings-row"><label for="setting-theme">主题</label><div class="settings-control"><select id="setting-theme"><option value="dark">Dark（默认深灰）</option><option value="midnight">Midnight（纯黑高对比）</option><option value="light">Light（浅色）</option></select></div></div>
<div class="settings-row"><label for="setting-bg">主背景色</label><div class="settings-control"><input id="setting-bg" type="color" aria-label="主背景色"><button type="button" id="setting-bg-reset">随主题</button></div></div></div>
<div class="settings-group"><h4>字体与源码区</h4>
<div class="settings-row"><label for="setting-editor-font-size">源码字号</label><div class="settings-control"><input id="setting-editor-font-size" type="range" min="10" max="22" step="1"><span id="setting-editor-font-size-val" class="settings-val"></span></div></div>
<div class="settings-row"><label for="setting-ui-font-size">界面字号</label><div class="settings-control"><input id="setting-ui-font-size" type="range" min="11" max="15" step="1"><span id="setting-ui-font-size-val" class="settings-val"></span></div></div>
<div class="settings-row"><label for="setting-font-family">源码字体</label><div class="settings-control"><select id="setting-font-family"><option value="">系统默认等宽</option><option value="'JetBrains Mono', monospace">JetBrains Mono</option><option value="'Fira Code', monospace">Fira Code</option><option value="'Cascadia Mono', monospace">Cascadia Mono</option><option value="'SF Mono', Menlo, monospace">SF Mono / Menlo</option></select></div></div>
<div class="settings-checks"><label><input id="setting-word-wrap" type="checkbox"> 源码自动换行</label><label><input id="setting-minimap" type="checkbox"> 显示缩略图</label><label title="在源码区按 X 切换。启用时暂时关闭源码自动换行"><input id="setting-source-wave-values" type="checkbox"> 源码下方显示游标值</label></div></div>
<div class="settings-group"><h4>波形区栏位（Surfer）</h4>
<div class="settings-checks"><label><input id="setting-surfer-menu" type="checkbox"> 菜单栏</label><label><input id="setting-surfer-toolbar" type="checkbox"> 工具栏</label><label><input id="setting-surfer-overview" type="checkbox"> 时间概览条</label><label><input id="setting-surfer-statusbar" type="checkbox"> 底部状态栏</label></div></div>
<div class="settings-group"><h4>追踪默认项</h4>
<div class="settings-row"><label for="setting-trace-depth">默认深度</label><div class="settings-control"><input id="setting-trace-depth" type="number" min="1" max="32"></div></div>
<div class="settings-checks"><label><input id="setting-trace-controls" type="checkbox"> 默认包含控制依赖</label></div></div>
</div><div class="settings-footer"><button type="button" id="settings-reset">恢复默认</button><button type="submit" class="primary">完成</button></div></form></dialog>`;
const editor = monaco.editor.create($("editor"), {
  value:
    "// 打开项目后，从 hierarchy 选择具体实例。\n// 同一模块的不同实例共享源码，但对应独立波形。",
  language: "systemverilog",
  theme: "vs-dark",
  readOnly: true,
  automaticLayout: true,
  minimap: { enabled: false },
  glyphMargin: false,
  lineNumbersMinChars: 3,
  lineDecorationsWidth: 6,
  fontSize: 13,
  lineHeight: 19,
  scrollBeyondLastLine: false,
  padding: { top: 4, bottom: 4 },
  renderLineHighlight: "all",
  wordWrap: "off",
});
const decoration = editor.createDecorationsCollection();
const trackableDecoration = editor.createDecorationsCollection();
const selectedSymbolDecoration = editor.createDecorationsCollection();
const waveform = new Waveform($("wave-container"));
function applyMonacoAppearance(s: YardSettings) {
  const base = s.theme === "light" ? "vs" : "vs-dark";
  const bg = s.customBg || (s.theme === "midnight" ? "#080b0f" : "");
  if (bg) {
    monaco.editor.defineTheme("yard-custom", {
      base,
      inherit: true,
      rules: [],
      colors: { "editor.background": bg },
    });
    monaco.editor.setTheme("yard-custom");
  } else {
    monaco.editor.setTheme(base);
  }
  const lineHeight = Math.max(15, Math.round(s.editorFontSize * 1.46));
  const valueHeight = Math.max(13, s.editorFontSize + 2);
  const source = $("editor");
  source.classList.toggle("show-source-wave-values", s.sourceWaveValues);
  source.style.setProperty("--source-code-height", `${lineHeight}px`);
  source.style.setProperty("--source-value-height", `${valueHeight}px`);
  source.style.setProperty(
    "--source-value-font-size",
    `${Math.max(10, s.editorFontSize - 2)}px`,
  );
  editor.updateOptions({
    fontSize: s.editorFontSize,
    lineHeight: lineHeight + (s.sourceWaveValues ? valueHeight : 0),
    fontFamily: s.editorFontFamily || undefined,
    wordWrap: s.wordWrap && !s.sourceWaveValues ? "on" : "off",
    minimap: { enabled: s.minimap },
  });
}
function hasCustomSurferAppearance(s: YardSettings) {
  return (
    surferThemeFor(s.theme) !== null ||
    !s.surferMenu ||
    !s.surferToolbar ||
    !s.surferOverview ||
    !s.surferStatusbar
  );
}
function syncSurferAppearance(s: YardSettings) {
  void waveform.ready
    .then(() =>
      waveform.request("appearance", {
        theme: surferThemeFor(s.theme),
        showMenu: s.surferMenu,
        showToolbar: s.surferToolbar,
        showOverview: s.surferOverview,
        showStatusbar: s.surferStatusbar,
      }),
    )
    .catch(() => {
      /* Surfer may still be unavailable in tests without WASM */
    });
}
function populateSettingsDialog(s: YardSettings) {
  $<HTMLSelectElement>("setting-theme").value = s.theme;
  $<HTMLInputElement>("setting-bg").value = s.customBg || defaultBgFor(s.theme);
  $<HTMLInputElement>("setting-editor-font-size").value = String(
    s.editorFontSize,
  );
  $("setting-editor-font-size-val").textContent = `${s.editorFontSize}px`;
  $<HTMLInputElement>("setting-ui-font-size").value = String(s.uiFontSize);
  $("setting-ui-font-size-val").textContent = `${s.uiFontSize}px`;
  $<HTMLSelectElement>("setting-font-family").value = s.editorFontFamily;
  $<HTMLInputElement>("setting-word-wrap").checked = s.wordWrap;
  $<HTMLInputElement>("setting-word-wrap").disabled = s.sourceWaveValues;
  $<HTMLInputElement>("setting-source-wave-values").checked =
    s.sourceWaveValues;
  $<HTMLInputElement>("setting-minimap").checked = s.minimap;
  $<HTMLInputElement>("setting-surfer-menu").checked = s.surferMenu;
  $<HTMLInputElement>("setting-surfer-toolbar").checked = s.surferToolbar;
  $<HTMLInputElement>("setting-surfer-overview").checked = s.surferOverview;
  $<HTMLInputElement>("setting-surfer-statusbar").checked = s.surferStatusbar;
  $<HTMLInputElement>("setting-trace-depth").value = String(s.traceDepth);
  $<HTMLInputElement>("setting-trace-controls").checked = s.traceControls;
}
function applySettings(
  next: Partial<YardSettings>,
  options: {
    persist?: boolean;
    syncSurfer?: boolean;
    syncTrace?: boolean;
  } = {},
) {
  const toggling =
    next.sourceWaveValues !== undefined &&
    next.sourceWaveValues !== settings.sourceWaveValues;
  const cursor = editor.getPosition();
  const anchor =
    toggling &&
    cursor &&
    editor.getVisibleRanges().some((r) => r.containsPosition(cursor))
      ? { lineNumber: cursor.lineNumber, column: 1 }
      : toggling
        ? editor.getVisibleRanges()[0]?.getStartPosition()
        : null;
  const anchorTop = anchor
    ? editor.getScrolledVisiblePosition(anchor)?.top
    : undefined;
  settings = normalizeSettings({ ...settings, ...next });
  applyDocumentTheme(settings);
  applyMonacoAppearance(settings);
  if (options.syncTrace) {
    $<HTMLInputElement>("trace-depth").value = String(settings.traceDepth);
    $<HTMLInputElement>("trace-controls").checked = settings.traceControls;
  }
  if (options.persist) saveSettings(settings);
  if (options.syncSurfer) syncSurferAppearance(settings);
  populateSettingsDialog(settings);
  editor.layout();
  if (anchor && anchorTop !== undefined) {
    editor.setScrollTop(
      editor.getTopForLineNumber(anchor.lineNumber) - anchorTop,
    );
  }
  if (toggling && settings.sourceWaveValues) {
    if (!bindingSummary) notice("已开启源码游标值，请先加载波形。");
    else if (waveIdentity?.provenance === "mismatch")
      notice("波形与当前构建不一致，已暂停显示源码游标值。", true);
    else if (snapshot?.cursor == null)
      notice("请在波形区单击设置游标，或输入 tick 后点击「定位」。");
  }
  sourceValues?.schedule();
}
applySettings(settings, {
  persist: false,
  syncSurfer: hasCustomSurferAppearance(settings),
  syncTrace: true,
});
$("settings").onclick = () => {
  populateSettingsDialog(settings);
  $<HTMLDialogElement>("settings-dialog").showModal();
};
$("setting-theme").onchange = (event) =>
  applySettings(
    { theme: (event.target as HTMLSelectElement).value as ThemeId },
    { persist: true, syncSurfer: true },
  );
$("setting-bg").oninput = (event) =>
  applySettings(
    { customBg: (event.target as HTMLInputElement).value },
    { persist: true },
  );
$("setting-bg-reset").onclick = () =>
  applySettings({ customBg: "" }, { persist: true });
$("setting-editor-font-size").oninput = (event) =>
  applySettings(
    { editorFontSize: Number((event.target as HTMLInputElement).value) },
    { persist: true },
  );
$("setting-ui-font-size").oninput = (event) =>
  applySettings(
    { uiFontSize: Number((event.target as HTMLInputElement).value) },
    { persist: true },
  );
$("setting-font-family").onchange = (event) =>
  applySettings(
    { editorFontFamily: (event.target as HTMLSelectElement).value },
    { persist: true },
  );
$("setting-word-wrap").onchange = (event) =>
  applySettings(
    { wordWrap: (event.target as HTMLInputElement).checked },
    { persist: true },
  );
$("setting-source-wave-values").onchange = (event) =>
  applySettings(
    { sourceWaveValues: (event.target as HTMLInputElement).checked },
    { persist: true },
  );
$("setting-minimap").onchange = (event) =>
  applySettings(
    { minimap: (event.target as HTMLInputElement).checked },
    { persist: true },
  );
$("setting-surfer-menu").onchange = (event) =>
  applySettings(
    { surferMenu: (event.target as HTMLInputElement).checked },
    { persist: true, syncSurfer: true },
  );
$("setting-surfer-toolbar").onchange = (event) =>
  applySettings(
    { surferToolbar: (event.target as HTMLInputElement).checked },
    { persist: true, syncSurfer: true },
  );
$("setting-surfer-overview").onchange = (event) =>
  applySettings(
    { surferOverview: (event.target as HTMLInputElement).checked },
    { persist: true, syncSurfer: true },
  );
$("setting-surfer-statusbar").onchange = (event) =>
  applySettings(
    { surferStatusbar: (event.target as HTMLInputElement).checked },
    { persist: true, syncSurfer: true },
  );
$("setting-trace-depth").onchange = (event) =>
  applySettings(
    { traceDepth: Number((event.target as HTMLInputElement).value) },
    { persist: true, syncTrace: true },
  );
$("setting-trace-controls").onchange = (event) =>
  applySettings(
    { traceControls: (event.target as HTMLInputElement).checked },
    { persist: true, syncTrace: true },
  );
$("settings-reset").onclick = () =>
  applySettings(
    { ...DEFAULT_SETTINGS },
    { persist: true, syncSurfer: true, syncTrace: true },
  );
window.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === ",") {
    event.preventDefault();
    const dialog = $<HTMLDialogElement>("settings-dialog");
    if (dialog.open) dialog.close();
    else {
      populateSettingsDialog(settings);
      dialog.showModal();
    }
  } else if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.key === "=" || event.key === "+" || event.key === "-")
  ) {
    event.preventDefault();
    const delta = event.key === "-" ? -1 : 1;
    applySettings(
      { editorFontSize: settings.editorFontSize + delta },
      { persist: true },
    );
  }
});
const paneLayoutKey = "yard:pane-layout:v1";
const sidebarSplitKey = "yard:sidebar-split:v1";
const workspace = document.querySelector<HTMLElement>(".workspace")!;
const mainPane = document.querySelector<HTMLElement>("main")!;
const sidebar = document.querySelector<HTMLElement>("aside")!;
const treePane = $("tree");
const sourcePane = $("source");
const sidebarResizer = $("sidebar-resizer");
const sidebarSplitResizer = $("sidebar-split-resizer");
const sourceResizer = $("source-resizer");
const minimumSidebarWidth = 140;
const minimumMainWidth = 520;
const minimumSourceHeight = 120;
const minimumLowerHeight = 140;
const minimumTreeHeight = 72;
const minimumSymbolsHeight = 96;
type PaneLayout = { sidebarWidth?: number; sourceHeight?: number };
let paneLayout: PaneLayout = {};
try {
  paneLayout = JSON.parse(localStorage.getItem(paneLayoutKey) ?? "{}");
} catch {
  paneLayout = {};
}
let sidebarTreeHeight: number | undefined;
try {
  const saved = Number(localStorage.getItem(sidebarSplitKey));
  if (Number.isFinite(saved) && saved > 0) sidebarTreeHeight = saved;
} catch {
  sidebarTreeHeight = undefined;
}
function saveSidebarTreeHeight(height: number) {
  sidebarTreeHeight = height;
  try {
    localStorage.setItem(sidebarSplitKey, String(height));
  } catch {
    // Resizing still works when persistent browser storage is unavailable.
  }
}
function savePaneLayout() {
  try {
    localStorage.setItem(paneLayoutKey, JSON.stringify(paneLayout));
  } catch {
    // Resizing still works when persistent browser storage is unavailable.
  }
}
function relayoutPanes(includeWaveform = false) {
  editor.layout();
  if (includeWaveform)
    waveform.frame.contentWindow?.dispatchEvent(new Event("resize"));
}
function setSidebarWidth(width: number, persist = false) {
  const maximum = Math.max(
    minimumSidebarWidth,
    workspace.clientWidth - minimumMainWidth - sidebarResizer.offsetWidth,
  );
  const value = Math.round(
    Math.min(maximum, Math.max(minimumSidebarWidth, width)),
  );
  workspace.style.setProperty("--sidebar-width", `${value}px`);
  sidebarResizer.setAttribute("aria-valuemin", String(minimumSidebarWidth));
  sidebarResizer.setAttribute("aria-valuemax", String(Math.round(maximum)));
  sidebarResizer.setAttribute("aria-valuenow", String(value));
  if (persist) {
    paneLayout.sidebarWidth = value;
    savePaneLayout();
  }
  relayoutPanes();
}
function maximumSourceHeight() {
  return Math.max(
    minimumSourceHeight,
    mainPane.getBoundingClientRect().bottom -
      sourcePane.getBoundingClientRect().top -
      sourceResizer.offsetHeight -
      minimumLowerHeight,
  );
}
function setSourceHeight(height: number, persist = false) {
  const maximum = maximumSourceHeight();
  const value = Math.round(
    Math.min(maximum, Math.max(minimumSourceHeight, height)),
  );
  mainPane.style.setProperty("--source-height", `${value}px`);
  sourceResizer.setAttribute("aria-valuemin", String(minimumSourceHeight));
  sourceResizer.setAttribute("aria-valuemax", String(Math.round(maximum)));
  sourceResizer.setAttribute("aria-valuenow", String(value));
  if (persist) {
    paneLayout.sourceHeight = value;
    savePaneLayout();
  }
  relayoutPanes();
}
function maximumTreeHeight() {
  return Math.max(
    minimumTreeHeight,
    sidebar.getBoundingClientRect().bottom -
      treePane.getBoundingClientRect().top -
      sidebarSplitResizer.offsetHeight -
      minimumSymbolsHeight,
  );
}
function setTreeHeight(height: number, persist = false) {
  const maximum = maximumTreeHeight();
  const value = Math.round(
    Math.min(maximum, Math.max(minimumTreeHeight, height)),
  );
  sidebar.style.setProperty("--tree-height", `${value}px`);
  sidebarSplitResizer.setAttribute("aria-valuemin", String(minimumTreeHeight));
  sidebarSplitResizer.setAttribute(
    "aria-valuemax",
    String(Math.round(maximum)),
  );
  sidebarSplitResizer.setAttribute("aria-valuenow", String(value));
  if (persist) saveSidebarTreeHeight(value);
}
function finishPaneResize(className: string) {
  document.body.classList.remove(className, "resizing-panes");
  relayoutPanes(true);
}
sidebarSplitResizer.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  sidebarSplitResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("resizing-rows", "resizing-panes");
  const move = (moveEvent: PointerEvent) => {
    setTreeHeight(moveEvent.clientY - treePane.getBoundingClientRect().top);
  };
  const finish = () => {
    sidebarSplitResizer.removeEventListener("pointermove", move);
    sidebarSplitResizer.removeEventListener("pointerup", finish);
    sidebarSplitResizer.removeEventListener("pointercancel", finish);
    setTreeHeight(treePane.getBoundingClientRect().height, true);
    finishPaneResize("resizing-rows");
  };
  sidebarSplitResizer.addEventListener("pointermove", move);
  sidebarSplitResizer.addEventListener("pointerup", finish);
  sidebarSplitResizer.addEventListener("pointercancel", finish);
});
sidebarSplitResizer.addEventListener("keydown", (event) => {
  const delta =
    event.key === "ArrowUp" ? -16 : event.key === "ArrowDown" ? 16 : 0;
  if (!delta && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const height =
    event.key === "Home"
      ? minimumTreeHeight
      : event.key === "End"
        ? maximumTreeHeight()
        : treePane.getBoundingClientRect().height + delta;
  setTreeHeight(height, true);
});
sidebarSplitResizer.ondblclick = () =>
  setTreeHeight(sidebar.clientHeight * 0.42, true);
sidebarResizer.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  sidebarResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("resizing-columns", "resizing-panes");
  const move = (moveEvent: PointerEvent) => {
    setSidebarWidth(moveEvent.clientX - workspace.getBoundingClientRect().left);
  };
  const finish = () => {
    sidebarResizer.removeEventListener("pointermove", move);
    sidebarResizer.removeEventListener("pointerup", finish);
    sidebarResizer.removeEventListener("pointercancel", finish);
    setSidebarWidth(sidebar.getBoundingClientRect().width, true);
    finishPaneResize("resizing-columns");
  };
  sidebarResizer.addEventListener("pointermove", move);
  sidebarResizer.addEventListener("pointerup", finish);
  sidebarResizer.addEventListener("pointercancel", finish);
});
sourceResizer.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  sourceResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("resizing-rows", "resizing-panes");
  const move = (moveEvent: PointerEvent) => {
    setSourceHeight(moveEvent.clientY - sourcePane.getBoundingClientRect().top);
  };
  const finish = () => {
    sourceResizer.removeEventListener("pointermove", move);
    sourceResizer.removeEventListener("pointerup", finish);
    sourceResizer.removeEventListener("pointercancel", finish);
    setSourceHeight(sourcePane.getBoundingClientRect().height, true);
    finishPaneResize("resizing-rows");
  };
  sourceResizer.addEventListener("pointermove", move);
  sourceResizer.addEventListener("pointerup", finish);
  sourceResizer.addEventListener("pointercancel", finish);
});
sidebarResizer.addEventListener("keydown", (event) => {
  const delta =
    event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
  if (!delta && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const width =
    event.key === "Home"
      ? minimumSidebarWidth
      : event.key === "End"
        ? workspace.clientWidth
        : sidebar.getBoundingClientRect().width + delta;
  setSidebarWidth(width, true);
  relayoutPanes(true);
});
sourceResizer.addEventListener("keydown", (event) => {
  const delta =
    event.key === "ArrowUp" ? -16 : event.key === "ArrowDown" ? 16 : 0;
  if (!delta && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const height =
    event.key === "Home"
      ? minimumSourceHeight
      : event.key === "End"
        ? maximumSourceHeight()
        : sourcePane.getBoundingClientRect().height + delta;
  setSourceHeight(height, true);
  relayoutPanes(true);
});
sidebarResizer.ondblclick = () =>
  setSidebarWidth(innerWidth <= 1000 ? 195 : 230, true);
sourceResizer.ondblclick = () =>
  setSourceHeight(
    (mainPane.clientHeight -
      document.querySelector<HTMLElement>(".sourcebar")!.offsetHeight) *
      0.54,
    true,
  );
requestAnimationFrame(() => {
  setSidebarWidth(paneLayout.sidebarWidth ?? (innerWidth <= 1000 ? 195 : 230));
  setTreeHeight(sidebarTreeHeight ?? sidebar.clientHeight * 0.42);
  setSourceHeight(
    paneLayout.sourceHeight ??
      (mainPane.clientHeight -
        document.querySelector<HTMLElement>(".sourcebar")!.offsetHeight) *
        0.54,
  );
  relayoutPanes(true);
});
window.addEventListener("resize", () => {
  setSidebarWidth(sidebar.getBoundingClientRect().width);
  setTreeHeight(treePane.getBoundingClientRect().height);
  setSourceHeight(sourcePane.getBoundingClientRect().height);
  relayoutPanes(true);
});
let project: Project | null = null,
  manifest = "",
  currentInstance: Instance | null = null,
  sourceContextInstance: Instance | null = null,
  currentSymbol: SymbolInfo | null = null,
  currentArrayIndices: number[] = [],
  currentFile = "",
  bindingSummary: BindingSummary | null = null,
  snapshot: Snapshot | null = null,
  waveIdentity: WaveIdentity | null = null;
class StaleRequest extends Error {}
async function rpc<T>(
  target: string,
  action: string,
  args: Record<string, unknown> = {},
) {
  const owner = project;
  const wave = waveIdentity;
  const result = await requestRpc<T>(target, action, {
    bindingHash: wave?.hash ?? null,
    ...args,
  });
  if (owner !== project) throw new StaleRequest();
  if (
    wave !== waveIdentity &&
    [
      "symbol",
      "symbols_by_id",
      "symbols_page",
      "resolve",
      "trace",
      "parent_connection",
      "wave_lookup",
      "signal_search",
    ].includes(action)
  )
    throw new StaleRequest();
  return result;
}
let sourceWaveSelectionKey = "";
let displayedWavePaths = new Set<string>();
function updateWaveSnapshot(next: Snapshot) {
  const cursorChanged = snapshot?.cursor !== next.cursor;
  const sourceChanged =
    pathKey(snapshot?.selected) !== pathKey(next.selected) ||
    snapshot?.displayed.length !== next.displayed.length ||
    snapshot?.displayed.some(
      ({ id, path }, i) =>
        id !== next.displayed[i].id ||
        pathKey(path) !== pathKey(next.displayed[i].path),
    );
  snapshot = next;
  if (sourceChanged) {
    sourceTargets = undefined;
    sourceWaveSelectionKey = JSON.stringify([
      next.selected,
      next.displayed.map(({ path }) => path),
    ]);
    displayedWavePaths = new Set(
      next.displayed.map(({ path }) => pathKey(path)),
    );
    refreshLocalBranches();
  }
  if (sourceChanged || cursorChanged) sourceValues?.schedule();
}
const pathKey = (path: string[] | null | undefined) =>
  JSON.stringify(path ?? []);
let symbols: SymbolInfo[] = [];
// Bindings live server-side (one store per build and waveform); this cache holds the ones the
// UI has already received, so per-design JSON never crosses the bridge.
const bindingCache = new Map<string, Binding>();
let lastActivation = 0;
let lastTrace: any = null;
let traceRequest = 0;
const tracePageSize = 20;
let symbolFilter = "";
let portsOnly = false;
function remember<T extends SymbolInfo>(items: T[]): T[] {
  for (const item of items)
    if (item?.binding) bindingCache.set(item.id, item.binding);
  return items;
}
function bindingOf(symbol: SymbolInfo | null | undefined): Binding | undefined {
  return symbol ? bindingCache.get(symbol.id) : undefined;
}
function matchedWaves(symbol: SymbolInfo) {
  const binding = bindingOf(symbol);
  return binding?.state === "matched" ? binding.waves : [];
}
let symbolTotal = 0;
let nextSymbolOffset: number | null = null;
let navigation = 0;
let sourceLoadSequence = 0;
let busy = false;
let activeJob: { id: string; controller: AbortController } | null = null;
let loadingWave = false;
let waveNavigation = 0;
let cursorDirty = false;
let history: { instance: string; span: Span }[] = [];
let historyIndex = -1;
interface TraceLocation {
  instance: string;
  location: Span;
  text: string;
  kind: string;
  depth: number;
  arrayAccess?: "dynamic" | "whole";
  port?: SymbolInfo;
  // `int x = 0;` makes the declaration its own first "driver". Stepping to it
  // looks like a jump to the declaration, so real assignments rank first.
  initializer: boolean;
}
let traceNavigation: {
  direction: "drivers" | "loads";
  origin: SymbolInfo;
  label: string;
  targets: TraceLocation[];
  index: number;
} | null = null;
let sourceClickSequence = 0;
let lastSourceClick: { key: string; at: number } | null = null;
const models = new Map<string, monaco.editor.ITextModel>();
const trackableCache = new Map<string, TrackableSpan[]>();
let visibleTrackableSpans: TrackableSpan[] = [];
const generateCache = new Map<string, Promise<SourceGenerate>>();
let activeGenerate: SourceGenerate | undefined;
let activeGenerateSpans: TrackableSpan[] | undefined;
let sourceTargets: SourceTargets | undefined;
const notice = (text: string, error = false) => {
  $("notice").textContent = text;
  $("notice").classList.toggle("error", error);
};
// Number of UI operations in flight; tests wait for 0 before measuring the
// editor, because navigation finishes asynchronously after a click.
let pendingWork = 0;
async function perform(work: () => Promise<void>) {
  pendingWork++;
  try {
    await work();
  } catch (e) {
    if (e instanceof StaleRequest) return;
    if (e instanceof JobCancelled) notice("任务已取消；已有可用索引保持不变。");
    else {
      notice(String(e), true);
      console.error(e);
    }
  } finally {
    pendingWork--;
  }
}
function button(text: string, callback: () => void, cls = "") {
  const b = document.createElement("button");
  b.textContent = text;
  b.className = cls;
  b.onclick = callback;
  return b;
}
function pathText(path: string[]) {
  return path.map((p) => (p.includes(".") ? `\\${p} ` : p)).join(".");
}
function updateSelectedSymbolHighlight() {
  const symbol = currentSymbol;
  document
    .querySelectorAll(".symbol-row.selected-signal")
    .forEach((row) => row.classList.remove("selected-signal"));
  if (symbol && symbol.instance === sourceContextInstance?.id)
    document
      .querySelector(`[data-symbol-id="${symbol.id}"]`)
      ?.classList.add("selected-signal");

  if (!symbol) {
    selectedSymbolDecoration.clear();
    return;
  }
  selectedSymbolDecoration.set(
    visibleTrackableSpans
      .filter((span) => span.kind === "symbol" && span.symbol === symbol.id)
      .map((span) => ({
        range: new monaco.Range(
          span.line,
          Math.max(1, span.column),
          span.endLine,
          Math.max(span.column + 1, span.endColumn),
        ),
        options: {
          inlineClassName: "selected-symbol-highlight",
          inlineClassNameAffectsLetterSpacing: false,
        },
      })),
  );
}
function updateTraceToolbar() {
  const hasSymbol = Boolean(currentSymbol);
  $<HTMLButtonElement>("trace-driver").disabled = !hasSymbol;
  $<HTMLButtonElement>("trace-load").disabled = !hasSymbol;
  $<HTMLButtonElement>("trace-previous").disabled =
    !traceNavigation || traceNavigation.index <= 0;
  $<HTMLButtonElement>("trace-next").disabled =
    !traceNavigation ||
    traceNavigation.index >= traceNavigation.targets.length - 1;
  if (!traceNavigation) {
    $("trace-position").textContent = "";
    return;
  }
  const label = traceNavigation.direction === "drivers" ? "Driver" : "Load";
  $("trace-position").textContent =
    `${label} ${traceNavigation.index + 1}/${traceNavigation.targets.length}`;
}
function parentConnectionPort() {
  if (
    currentSymbol &&
    currentInstance?.id === currentSymbol.instance &&
    currentSymbol.kind === "PORT"
  )
    return currentSymbol;
  const target = traceNavigation?.targets[traceNavigation.index];
  if (!target || target.instance !== currentInstance?.id) return null;
  return target.port ?? null;
}
function updateParentConnectionButton() {
  $<HTMLButtonElement>("parent-connection").disabled = !currentInstance?.parent;
}
function clearTraceNavigation() {
  traceNavigation = null;
  updateTraceToolbar();
  updateParentConnectionButton();
}
function resetTraceResults() {
  traceRequest++;
  lastTrace = null;
  $("trace-add-waves").setAttribute("disabled", "");
  $("trace-results").replaceChildren();
  showTraceMessage("选中信号后，点击上方 Driver 或 Loads 查看可跳转位置。");
}
function showTraceMessage(message: string) {
  const hint = document.createElement("p");
  hint.className = "trace-empty";
  hint.textContent = message;
  $("trace-results").append(hint);
}
function arrayLabel(symbol: SymbolInfo) {
  return (
    symbol.name + currentArrayIndices.map((index) => `[${index}]`).join("")
  );
}
function showSelectedSymbol(symbol: SymbolInfo) {
  currentSymbol = symbol;
  updateSelectedSymbolHighlight();
  $<HTMLButtonElement>("drivers").disabled = false;
  $<HTMLButtonElement>("loads").disabled = false;
  $("selected-symbol").textContent = arrayLabel(symbol);
  const binding = bindingOf(symbol);
  const states: Record<string, string> = {
    matched:
      binding?.method === "array-elements"
        ? `已匹配 ${binding.waves.length} 个数组元素`
        : "已匹配波形",
    ambiguous: "波形匹配有歧义",
    unmapped: "没有对应波形",
    width_mismatch: "位宽不一致",
  };
  $("symbol-detail").textContent =
    `${symbol.width ?? "?"} bit · ${symbol.dtype} · ${symbol.direction} · ${(binding ? states[binding.state] : undefined) ?? "请先加载波形"}`;
  $<HTMLButtonElement>("add-wave").disabled = binding?.state !== "matched";
  updateParentConnectionButton();
  updateTraceToolbar();
}
function selectSheet(sheet: "wave" | "trace") {
  $("wave-sheet").hidden = sheet !== "wave";
  $("trace-sheet").hidden = sheet !== "trace";
  $("wave-controls").hidden = sheet !== "wave";
  $("wave-tab").classList.toggle("active", sheet === "wave");
  $("trace-tab").classList.toggle("active", sheet === "trace");
  if (sheet === "wave")
    requestAnimationFrame(() =>
      waveform.frame.contentWindow?.dispatchEvent(new Event("resize")),
    );
}
async function openProject(force = false, simulate = false) {
  if (busy || loadingWave) return;
  busy = true;
  $<HTMLButtonElement>("open").disabled = true;
  try {
    const requested = $<HTMLInputElement>("manifest").value.trim();
    notice(
      simulate ? "正在编译仿真程序并运行测试…" : "正在展开设计并建立索引…",
    );
    const controller = new AbortController();
    $("job-progress").hidden = false;
    project = await runJob<Project>(
      requested,
      "build",
      { force, simulate },
      {
        signal: controller.signal,
        onStart: (id) => (activeJob = { id, controller }),
        onProgress: (state) => {
          $<HTMLProgressElement>("progress").value = state.percent;
          $("progress-text").textContent =
            `${state.percent}% · ${state.message}`;
          if (state.log) $("progress-text").title = state.log;
        },
      },
    );
    manifest = project.manifest;
    navigation++;
    sourceClickSequence++;
    searchSequence++;
    clearTimeout(searchTimer);
    $<HTMLInputElement>("search").value = "";
    $("instance-options").replaceChildren();
    $("instance-options").hidden = true;
    clearWave(Boolean(waveIdentity));
    $<HTMLInputElement>("manifest").value = manifest;
    for (const model of models.values()) model.dispose();
    models.clear();
    trackableCache.clear();
    generateCache.clear();
    activeGenerate = undefined;
    activeGenerateSpans = undefined;
    visibleTrackableSpans = [];
    sourceValues?.schedule();
    trackableDecoration.clear();
    selectedSymbolDecoration.clear();
    currentFile = "";
    sourceLoadSequence++;
    currentInstance = null;
    sourceContextInstance = null;
    currentSymbol = null;
    currentArrayIndices = [];
    clearTraceNavigation();
    resetTraceResults();
    history = [];
    historyIndex = -1;
    lastSourceClick = null;
    const canRebuild = project.canRebuild !== false;
    const rebuildBtn = $<HTMLButtonElement>("rebuild");
    const simBtn = $<HTMLButtonElement>("simulate");
    rebuildBtn.disabled = !canRebuild;
    simBtn.disabled = !canRebuild;
    const offlineTip = canRebuild
      ? ""
      : "当前为离线索引模式（无需 Verilator）；重建索引或仿真请打开 yard.json 并配置本地 Verilator";
    rebuildBtn.title = offlineTip;
    simBtn.title = offlineTip;
    $("instance-count").textContent = String(project.instanceCount);
    $("project-status").textContent =
      `${project.name} · ${project.symbolCount} signals · ${project.offline ? "离线索引" : project.cacheHit ? "索引缓存" : `${project.seconds}s`}`;
    const files = $<HTMLSelectElement>("files");
    files.replaceChildren();
    for (const file of project.files.filter((f) =>
      /\.(sv|svh|v|vh)$/.test(f.path),
    )) {
      const o = document.createElement("option");
      o.value = file.id;
      o.textContent = file.path;
      files.add(o);
    }
    $("tree").replaceChildren();
    for (const root of await rpc<Instance[]>(manifest, "children"))
      await addTree(root, $("tree"));
    await selectInstance(project.root);
    $<HTMLInputElement>("wave-path").value = project.waveform ?? "";
    notice(
      project.offline
        ? `离线索引已打开（无需 Verilator） · ${project.tool}`
        : `${project.cacheHit ? "已复用索引" : "索引完成"} · ${project.tool}${project.sourceChanges.length ? " · 源码已变化，显示构建快照" : ""}`,
    );
    const session = await rpc<any>(manifest, "session_load");
    if (session?.buildId === project.buildId) {
      if (session.instance) await selectInstance(session.instance);
      if (session.span) await showSource(session.span, false);
      $<HTMLInputElement>("wave-path").value =
        session.wavePath || project.waveform || "";
    }
    if ($<HTMLInputElement>("wave-path").value) {
      await loadWave(session?.buildId === project.buildId ? session : null);
    }
  } finally {
    activeJob = null;
    $("job-progress").hidden = true;
    busy = false;
    $<HTMLButtonElement>("open").disabled = false;
  }
}
async function addTree(item: Instance, container: HTMLElement) {
  if (
    container.querySelector(
      `:scope > .tree-node > [data-instance="${item.id}"]`,
    )
  )
    return;
  const wrap = document.createElement("div");
  wrap.className = "tree-node";
  const row = document.createElement("div");
  row.className = "tree-row";
  row.dataset.instance = item.id;
  const exp = button(
    "▸",
    () =>
      perform(async () => {
        if (child.hidden) {
          if (!child.dataset.loaded) {
            await loadChildPage(item.id, child, 0);
          }
          child.hidden = false;
          exp.textContent = "▾";
        } else {
          child.hidden = true;
          exp.textContent = "▸";
        }
      }),
    "expand",
  );
  const label = button(
    item.name,
    () => perform(() => selectInstance(item.id)),
    "instance-label",
  );
  label.title = pathText(item.path);
  label.dataset.path = JSON.stringify(item.path);
  const type = document.createElement("small");
  type.textContent = item.kind === "GENERATE" ? "gen" : item.definition;
  row.append(exp, label, type);
  const child = document.createElement("div");
  child.className = "tree-children";
  child.hidden = true;
  wrap.append(row, child);
  container.append(wrap);
}

async function loadChildPage(
  parent: string,
  container: HTMLElement,
  offset: number,
) {
  container.querySelector(":scope > .load-more")?.remove();
  const page = await rpc<{
    items: Instance[];
    total: number;
    nextOffset: number | null;
  }>(manifest, "children_page", { parent, offset, limit: 250 });
  for (const item of page.items) await addTree(item, container);
  container.dataset.loaded = "1";
  container.dataset.total = String(page.total);
  if (page.nextOffset !== null) {
    const more = button(
      `继续加载层级（剩余 ${page.total - page.nextOffset}）`,
      () => perform(() => loadChildPage(parent, container, page.nextOffset!)),
      "load-more",
    );
    container.append(more);
  }
}
async function revealInstance(item: Instance) {
  const generation = navigation;
  const chain = item.parent
    ? await rpc<Instance[]>(manifest, "ancestors", { id: item.id })
    : [item];
  if (generation !== navigation) return;
  for (let i = 0; i < chain.length; i++) {
    const row = document.querySelector<HTMLElement>(
      `[data-instance="${chain[i].id}"]`,
    );
    if (row && i < chain.length - 1) {
      const child = row.nextElementSibling as HTMLElement;
      if (!child.dataset.loaded) {
        await loadChildPage(chain[i].id, child, 0);
        if (generation !== navigation) return;
      }
      if (
        chain[i + 1] &&
        !child.querySelector(`[data-instance="${chain[i + 1].id}"]`)
      ) {
        await addTree(chain[i + 1], child);
      }
      child.hidden = false;
      row.querySelector("button")!.textContent = "▾";
    }
  }
  document
    .querySelectorAll(".tree-row.selected")
    .forEach((e) => e.classList.remove("selected"));
  const row = document.querySelector(`[data-instance="${item.id}"]`);
  row?.classList.add("selected");
  row?.scrollIntoView({ block: "nearest" });
}
async function selectInstance(
  id: string,
  goSource = true,
  preserveTraceNavigation = false,
) {
  const generation = ++navigation;
  sourceLoadSequence++;
  const instance = await rpc<Instance | null>(manifest, "instance", { id });
  if (!instance || generation !== navigation) return;
  currentInstance = instance;
  sourceTargets = undefined;
  sourceContextInstance = null;
  let sourceContext = instance;
  if (!["MODULE", "IFACE"].includes(instance.kind) && instance.parent) {
    const chain = await rpc<Instance[]>(manifest, "ancestors", { id: id });
    if (generation !== navigation) return;
    sourceContext =
      [...chain]
        .reverse()
        .find((item) => ["MODULE", "IFACE"].includes(item.kind)) ??
      chain[0] ??
      instance;
  }
  sourceContextInstance = sourceContext;
  if (!preserveTraceNavigation) {
    clearTraceNavigation();
    resetTraceResults();
  }
  trackableDecoration.clear();
  selectedSymbolDecoration.clear();
  visibleTrackableSpans = [];
  sourceValues?.schedule();
  currentFile = "";
  $<HTMLSelectElement>("instance-options").value = instance.id;
  currentSymbol = null;
  if (!preserveTraceNavigation) currentArrayIndices = [];
  symbolTotal = 0;
  nextSymbolOffset = null;
  $<HTMLButtonElement>("drivers").disabled = true;
  $<HTMLButtonElement>("loads").disabled = true;
  $<HTMLButtonElement>("trace-driver").disabled = true;
  $<HTMLButtonElement>("trace-load").disabled = true;
  $<HTMLButtonElement>("parent-connection").disabled = true;
  symbols = [];
  $("symbols").replaceChildren();
  $("symbol-detail").textContent = "";
  $("selected-symbol").textContent = "选择源码或左侧信号";
  $<HTMLButtonElement>("add-wave").disabled = true;
  $("references").replaceChildren();
  $("instance-path").textContent = pathText(instance.path);
  $("parameters").textContent = Object.entries(instance.parameters)
    .map(([k, v]) => `${k}=${v}`)
    .join(" · ");
  // Commit the new source model before publishing the instance's signal list.
  // Otherwise the hierarchy and signal panes can already show the new
  // instance while Monaco still accepts clicks against the previous model.
  if (goSource && instance.location) await showSource(instance.location);
  if (generation !== navigation || currentInstance?.id !== instance.id) return;
  await reloadSymbols();
  if (generation !== navigation || currentInstance?.id !== instance.id) return;
  const calls = await rpc<any[]>(manifest, "calls", {
    instance: sourceContext.id,
  });
  if (generation !== navigation) return;
  renderCalls(calls);
  await revealInstance(instance);
  if (generation !== navigation || currentInstance?.id !== instance.id) return;
  updateParentConnectionButton();
  // A trace can jump into another instance. Keep its origin selected so the
  // Driver/Loads controls remain usable while stepping through locations.
  if (preserveTraceNavigation && traceNavigation)
    showSelectedSymbol(traceNavigation.origin);
}
function renderSymbols() {
  $("symbols").replaceChildren();
  $("symbol-count").textContent =
    symbols.length === symbolTotal
      ? String(symbolTotal)
      : `${symbols.length}/${symbolTotal}`;
  for (const symbol of symbols) {
    const row = button(
      "",
      () => perform(() => selectSymbol(symbol, true)),
      "symbol-row",
    );
    row.dataset.symbol = symbol.name;
    row.dataset.symbolId = symbol.id;
    const name = document.createElement("span");
    name.textContent = symbol.name;
    const meta = document.createElement("small");
    meta.textContent = `${symbol.width ?? "?"}b ${symbol.direction === "NONE" ? "" : symbol.direction}`;
    const status = document.createElement("i");
    const binding = bindingOf(symbol);
    status.className = binding?.state === "matched" ? "bound" : "unbound";
    status.title = binding?.state ?? "未加载波形";
    row.append(status, name, meta);
    $("symbols").append(row);
  }
  if (nextSymbolOffset !== null) {
    const more = button(
      `继续加载（剩余 ${symbolTotal - symbols.length}）`,
      () => perform(loadMoreSymbols),
      "load-more",
    );
    more.id = "load-more-symbols";
    $("symbols").append(more);
  }
  updateSelectedSymbolHighlight();
}

async function fetchSymbolPage(instance: string, offset: number) {
  return rpc<Page<SymbolInfo>>(manifest, "symbols_page", {
    instance,
    limit: 250,
    offset,
    filter: symbolFilter || undefined,
    direction: portsOnly ? "ports" : undefined,
  });
}
let symbolReloadSequence = 0;
async function reloadSymbols() {
  if (!sourceContextInstance) return;
  const instance = sourceContextInstance.id;
  const request = ++symbolReloadSequence;
  nextSymbolOffset = null;
  const page = await fetchSymbolPage(instance, 0);
  // Filter typing and the ports toggle can overlap; only the newest wins.
  if (
    request !== symbolReloadSequence ||
    sourceContextInstance?.id !== instance
  )
    return;
  symbols = remember(page.items);
  symbolTotal = page.total;
  nextSymbolOffset = page.nextOffset;
  renderSymbols();
}
async function loadMoreSymbols() {
  if (!sourceContextInstance || nextSymbolOffset === null) return;
  const instance = sourceContextInstance.id;
  const offset = nextSymbolOffset;
  const request = symbolReloadSequence;
  const page = await fetchSymbolPage(instance, offset);
  if (
    sourceContextInstance?.id !== instance ||
    request !== symbolReloadSequence ||
    offset !== nextSymbolOffset
  )
    return;
  symbols.push(...remember(page.items));
  symbolTotal = page.total;
  nextSymbolOffset = page.nextOffset;
  renderSymbols();
}

async function showDiagnostics() {
  const target = $<HTMLInputElement>("manifest").value.trim();
  notice("正在检查运行环境与工程文件…");
  const result = await rpc<Diagnostics>(target, "diagnostics");
  $("diagnostic-platform").textContent = result.platform;
  const list = $("diagnostic-list");
  list.replaceChildren();
  for (const check of result.checks) {
    const row = document.createElement("div");
    row.className = `diagnostic ${check.severity}`;
    const icon = document.createElement("b");
    icon.textContent = check.ok
      ? "✓"
      : check.severity === "warning"
        ? "!"
        : "×";
    const text = document.createElement("div");
    const summary = document.createElement("strong");
    summary.textContent = check.summary;
    const detail = document.createElement("small");
    detail.textContent = [check.detail, check.path].filter(Boolean).join(" · ");
    text.append(summary, detail);
    row.append(icon, text);
    list.append(row);
  }
  $("diagnostic-logs").textContent = result.logs.length
    ? `日志：${result.logs.join(" · ")}`
    : "尚无构建日志";
  $<HTMLDialogElement>("diagnostic-dialog").showModal();
  notice(
    result.ok ? "环境诊断通过。" : "环境诊断发现需要处理的问题。",
    !result.ok,
  );
}
async function markTrackableSignals(file: string, instance: string) {
  const key = `${project?.buildId}:${instance}:${file}`;
  let spans = trackableCache.get(key);
  if (!spans) {
    spans = await rpc<TrackableSpan[]>(manifest, "trackable", {
      locals: true,
      instance,
      file,
    });
    trackableCache.set(key, spans);
  }
  if (currentFile !== file || sourceContextInstance?.id !== instance) return;
  visibleTrackableSpans = spans;
  refreshLocalBranches();
  sourceValues?.schedule();
  trackableDecoration.set(
    spans.map((span) => ({
      range: new monaco.Range(
        span.line,
        Math.max(1, span.column),
        span.endLine,
        Math.max(span.column + 1, span.endColumn),
      ),
      options: {
        inlineClassName:
          span.kind === "instance"
            ? "trackable-signal trackable-instance"
            : "trackable-signal",
      },
    })),
  );
  updateSelectedSymbolHighlight();
}
async function showSource(span: Span, remember = true) {
  if (!currentInstance || !sourceContextInstance) return;
  const request = ++sourceLoadSequence;
  const viewInstanceAtLoad = currentInstance.id;
  const sourceContextAtLoad = sourceContextInstance.id;
  const key = `${project?.buildId}:${span.file}`;
  const data = await rpc<any>(manifest, "source", {
    id: span.file,
    metadataOnly: models.has(key),
  });
  if (
    request !== sourceLoadSequence ||
    currentInstance?.id !== viewInstanceAtLoad ||
    sourceContextInstance?.id !== sourceContextAtLoad
  )
    return;
  if (!models.has(key))
    models.set(
      key,
      monaco.editor.createModel(
        data.content,
        "systemverilog",
        monaco.Uri.parse(`yard://${key}/${data.path.split("/").pop()}`),
      ),
    );
  if (currentFile !== span.file) {
    visibleTrackableSpans = [];
    sourceValues?.schedule();
  }
  editor.setModel(models.get(key)!);
  currentFile = span.file;
  $<HTMLSelectElement>("files").value = span.file;
  const range = new monaco.Range(
    span.line,
    Math.max(1, span.column),
    span.endLine,
    Math.max(span.column + 1, span.endColumn),
  );
  editor.setPosition({
    lineNumber: span.line,
    column: Math.max(1, span.column),
  });
  editor.revealRangeInCenterIfOutsideViewport(range);
  decoration.set([
    {
      range,
      options: {
        isWholeLine: true,
        className: "source-selection",
        glyphMarginClassName: "source-glyph",
      },
    },
  ]);
  await markTrackableSignals(span.file, sourceContextAtLoad);
  if (
    request !== sourceLoadSequence ||
    currentInstance?.id !== viewInstanceAtLoad ||
    sourceContextInstance?.id !== sourceContextAtLoad ||
    currentFile !== span.file
  )
    return;
  if (data.changed)
    notice("源码文件已修改或移除；当前显示本次构建的源码快照。", true);
  if (remember) {
    history = history.slice(0, historyIndex + 1);
    history.push({ instance: currentInstance.id, span });
    historyIndex = history.length - 1;
  }
}
function selectSourceSpan(span: Span) {
  editor.setSelection(
    new monaco.Range(
      span.line,
      Math.max(1, span.column),
      span.endLine,
      Math.max(span.column + 1, span.endColumn),
    ),
  );
}
async function selectSymbol(
  symbol: SymbolInfo,
  jump = false,
  indices: number[] = [],
  activationPath?: string[],
) {
  // A search or trace row can survive a waveform change. Never put the
  // binding captured by such a row back into the current wave's cache.
  if (waveIdentity && !bindingCache.has(symbol.id)) {
    const refreshed = await symbolById(symbol.id);
    if (!refreshed) return;
    symbol = refreshed;
  }
  if (
    sourceContextInstance?.id !== symbol.instance &&
    currentInstance?.id !== symbol.instance &&
    (jump || !visibleTrackableSpans.some((span) => span.symbol === symbol.id))
  ) {
    const generation = navigation + 1;
    await selectInstance(symbol.instance, false);
    if (navigation !== generation || currentInstance?.id !== symbol.instance)
      return;
  }
  clearTraceNavigation();
  resetTraceResults();
  currentArrayIndices = indices;
  showSelectedSymbol(symbol);
  if (activationPath) await syncWaveSelection(symbol, indices, activationPath);
  else void syncWaveSelection(symbol, indices);
  if (jump && symbol.location) await showSource(symbol.location);
  const refs = await rpc<any[]>(manifest, "references", { id: symbol.id });
  if (currentSymbol?.id !== symbol.id) return;
  $("references").replaceChildren();
  const label = document.createElement("h4");
  label.textContent = `源码引用 · ${refs.length}`;
  $("references").append(label);
  for (const ref of refs.slice(0, 100))
    $("references").append(
      button(
        `${ref.access}  L${ref.line}:${ref.col}`,
        () =>
          perform(() =>
            showSource({
              file: ref.file,
              line: ref.line,
              column: ref.col,
              endLine: ref.endline,
              endColumn: ref.endcol,
            }),
          ),
        "reference",
      ),
    );
}
function renderCalls(calls: any[]) {
  $("calls").replaceChildren();
  if (!calls.length) return;
  const title = document.createElement("h4");
  title.textContent = `静态调用 · ${calls.length}`;
  $("calls").append(title);
  for (const call of calls.slice(0, 100)) {
    const row = document.createElement("div");
    row.append(
      button(
        `${call.name} · L${call.location.line}`,
        () => perform(() => showSource(call.location)),
        "reference",
      ),
    );
    if (call.state === "resolved-static")
      row.append(
        button(
          "进入定义",
          () => perform(() => showSource(call.target)),
          "call-definition",
        ),
      );
    else row.append(document.createTextNode("动态目标未解析"));
    $("calls").append(row);
  }
}
async function showTrace(direction: "drivers" | "loads") {
  const symbol = currentSymbol;
  if (!symbol) return;
  const request = ++traceRequest;
  const trace = await rpc<any>(manifest, "trace", {
    id: symbol.id,
    direction,
    depth: $<HTMLInputElement>("trace-depth").value || settings.traceDepth,
    budget: 150,
    controls: $<HTMLInputElement>("trace-controls").checked,
    indices: currentArrayIndices,
  });
  if (request !== traceRequest || currentSymbol?.id !== symbol.id) return;
  remember(Object.values(trace.symbols) as SymbolInfo[]);
  lastTrace = trace;
  $<HTMLButtonElement>("trace-add-waves").disabled = !Object.values(
    trace.symbols,
  ).some((item: any) => bindingOf(item)?.state === "matched");
  const container = $("trace-results");
  container.replaceChildren();
  const title = document.createElement("h4");
  title.textContent = `${arrayLabel(symbol)} · ${direction === "drivers" ? "Driver" : "Loads"} 依赖图 · ${trace.edges.length} 条关系${trace.truncated ? " · 达到深度/数量上限" : ""}`;
  container.append(title);
  if (!trace.edges.length)
    container.append(document.createTextNode("当前索引中没有可解析关系。"));
  appendTracePages(container, trace.edges, (edge: any) => {
    const stmt = trace.statements[edge.statement];
    const card = document.createElement("div");
    card.className = "trace-card";
    card.dataset.kind = edge.kind;
    const label = document.createElement("small");
    label.textContent = `${edge.depth} · ${edge.kind}${edge.cycle ? " · 环路，停止展开" : ""}`;
    card.append(label);
    for (const [sid, terminal] of [
      [
        edge.source,
        stmt.boundaries.some((b: string) => b.includes("scope resolution"))
          ? "未解析层级输入"
          : "常量/无数据输入",
      ],
      [edge.target, "终端读取"],
    ]) {
      const endpoint = trace.symbols[sid];
      card.append(
        endpoint
          ? button(
              pathText(endpoint.path),
              () => perform(() => selectSymbol(endpoint, true)),
              "trace-symbol",
            )
          : document.createTextNode(terminal),
      );
      if (sid === edge.source) card.append(document.createTextNode(" → "));
    }
    if (stmt.location)
      card.append(
        button(
          stmt.text || `L${stmt.location.line}`,
          () =>
            perform(async () => {
              await selectInstance(stmt.instance, false);
              await showSource(stmt.location);
            }),
          "trace-source",
        ),
      );
    const detail = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "表达式与条件";
    detail.append(summary);
    const content = document.createElement("pre");
    content.textContent = JSON.stringify(
      { expression: stmt.expression, controls: stmt.controls },
      null,
      2,
    );
    detail.append(content);
    card.append(detail);
    if (stmt.boundaries.length) {
      const boundary = document.createElement("p");
      boundary.className = "trace-boundary";
      boundary.textContent = stmt.boundaries.join("; ");
      card.append(boundary);
    }
    return card;
  });
}
$("drivers").onclick = () => perform(() => showTrace("drivers"));
$("loads").onclick = () => perform(() => showTrace("loads"));
$("wave-tab").onclick = () => selectSheet("wave");
$("trace-tab").onclick = () => selectSheet("trace");

function appendTracePages<T>(
  container: HTMLElement,
  items: T[],
  render: (item: T, index: number) => HTMLElement,
) {
  let shown = 0;
  const more = button("", appendPage, "trace-more");
  function appendPage() {
    more.remove();
    const end = Math.min(shown + tracePageSize, items.length);
    for (; shown < end; shown++) container.append(render(items[shown], shown));
    if (shown < items.length) {
      more.textContent = `显示更多（${shown}/${items.length}）`;
      container.append(more);
    }
  }
  appendPage();
}

function renderTraceLocations(limited: boolean) {
  const trace = traceNavigation;
  if (!trace) return;
  const container = $("trace-results");
  container.replaceChildren();
  lastTrace = null;
  $<HTMLButtonElement>("trace-add-waves").disabled = true;
  const title = document.createElement("h4");
  title.textContent = `${trace.label} · ${trace.direction === "drivers" ? "Driver" : "Load"} · ${trace.targets.length} 个位置${limited ? " · 达到追踪上限" : ""}`;
  container.append(title);
  const list = document.createElement("div");
  list.className = "trace-locations";
  container.append(list);
  appendTracePages(list, trace.targets, (target, index) => {
    const row = button(
      "",
      () => perform(() => jumpToTraceTarget(index)),
      "trace-location",
    );
    row.dataset.traceIndex = String(index);
    row.setAttribute("aria-current", String(index === trace.index));
    const label = document.createElement("span");
    label.textContent = `${index + 1} · L${target.location.line}`;
    const code = document.createElement("code");
    code.textContent = target.text.replace(/\s+/g, " ") || "定位源码";
    row.title = target.text;
    row.append(label, code);
    if (target.arrayAccess) {
      const detail = document.createElement("small");
      detail.textContent =
        target.arrayAccess === "dynamic"
          ? "动态下标，可能命中"
          : trace.direction === "drivers"
            ? "写入整个所选维度"
            : "读取整个所选维度";
      row.append(detail);
    }
    return row;
  });
}

async function jumpToTraceTarget(index: number) {
  const trace = traceNavigation;
  if (!trace || index < 0 || index >= trace.targets.length) return;
  trace.index = index;
  const target = trace.targets[index];
  if (currentInstance?.id !== target.instance)
    await selectInstance(target.instance, false, true);
  if (
    traceNavigation !== trace ||
    currentInstance?.id !== target.instance ||
    trace.index !== index
  )
    return;
  await showSource(target.location);
  if (traceNavigation !== trace || trace.index !== index) return;
  updateTraceToolbar();
  updateParentConnectionButton();
  $("trace-results")
    .querySelectorAll<HTMLElement>(".trace-location")
    .forEach((row) => {
      row.setAttribute(
        "aria-current",
        String(Number(row.dataset.traceIndex) === index),
      );
    });
  const label = trace.direction === "drivers" ? "Driver" : "Load";
  notice(
    `${pathText(trace.origin.path)} · ${label} ${index + 1}/${trace.targets.length} · L${target.location.line}`,
  );
}

async function startTraceNavigation(direction: "drivers" | "loads") {
  const origin = currentSymbol;
  if (!origin) return;
  const traceLabel = arrayLabel(origin);
  const request = ++traceRequest;
  const trace = await rpc<any>(manifest, "trace", {
    id: origin.id,
    direction,
    direct: true,
    depth: 32,
    budget: 1000,
    indices: currentArrayIndices,
  });
  if (request !== traceRequest || currentSymbol?.id !== origin.id) return;
  const lookup = direction === "drivers" ? "target" : "source";
  const endpoint = direction === "drivers" ? "source" : "target";
  const adjacent = new Map<string, any[]>();
  for (const edge of trace.edges) {
    const key = edge[lookup];
    if (!key) continue;
    if (!adjacent.has(key)) adjacent.set(key, []);
    adjacent.get(key)!.push(edge);
  }
  // Treat module ports as transparent and stop each branch at the first
  // executable data/read statement inside or outside the child instance.
  const directEdges: any[] = [];
  const queue = [origin.id];
  const visited = new Set<string>();
  while (queue.length) {
    const symbol = queue.shift()!;
    if (visited.has(symbol)) continue;
    visited.add(symbol);
    for (const edge of adjacent.get(symbol) ?? []) {
      const next = edge[endpoint];
      if (edge.kind === "port" && next) queue.push(next);
      else directEdges.push(edge);
    }
  }
  const ports = new Map<string, SymbolInfo>();
  for (const id of visited) {
    const port = trace.symbols[id];
    if (port?.kind === "PORT" && !ports.has(port.instance))
      ports.set(port.instance, port);
  }
  const seen = new Set<string>();
  const targets: TraceLocation[] = [];
  const candidates = directEdges.length
    ? directEdges
    : trace.edges.filter((edge: any) => edge.depth === 1);
  for (const edge of candidates) {
    const statement = trace.statements[edge.statement];
    if (!statement?.location || !statement.instance) continue;
    const key = [
      statement.instance,
      statement.location.file,
      statement.location.line,
      statement.location.column,
    ].join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    const initializer =
      direction === "drivers" &&
      (statement.writes as string[]).some((id) => {
        const written = trace.symbols[id]?.location;
        return (
          written &&
          written.file === statement.location.file &&
          written.line === statement.location.line
        );
      });
    targets.push({
      initializer,
      instance: statement.instance,
      location: statement.location,
      text: statement.text ?? "",
      kind: edge.kind,
      depth: edge.depth,
      arrayAccess: edge.arrayAccess,
      port: ports.get(statement.instance),
    });
  }
  targets.sort(
    (left, right) =>
      Number(left.initializer) - Number(right.initializer) ||
      left.depth - right.depth ||
      left.location.file.localeCompare(right.location.file) ||
      left.location.line - right.location.line ||
      left.location.column - right.location.column ||
      left.instance.localeCompare(right.instance),
  );
  if (!targets.length) {
    clearTraceNavigation();
    resetTraceResults();
    $("trace-results").replaceChildren();
    const message = `${traceLabel} 没有可定位的直接 ${direction === "drivers" ? "Driver" : "Load"}。`;
    showTraceMessage(message);
    notice(message);
    return;
  }
  traceNavigation = { direction, origin, label: traceLabel, targets, index: 0 };
  renderTraceLocations(trace.truncated);
  await jumpToTraceTarget(0);
}

$("trace-driver").onclick = () =>
  perform(() => startTraceNavigation("drivers"));
$("trace-load").onclick = () => perform(() => startTraceNavigation("loads"));
$("trace-previous").onclick = () =>
  perform(() => jumpToTraceTarget((traceNavigation?.index ?? 0) - 1));
$("trace-next").onclick = () =>
  perform(() => jumpToTraceTarget((traceNavigation?.index ?? -1) + 1));
function isDisplayed(path: string[]) {
  return displayedWavePaths.has(pathKey(path));
}
// Source → waveform: selecting a signal that is already displayed focuses its
// row in Surfer, as nTrace/nWave keep their selections in step.
async function syncWaveSelection(
  symbol: SymbolInfo,
  indices: number[],
  activated?: string[],
) {
  if (loadingWave) return;
  const wave = waveIdentity;
  const waves = matchedWaves(symbol).filter(({ path }) => {
    if (activated) return pathKey(activated) === pathKey(path);
    if (!indices.length) return true;
    const element = waveformArrayIndices(symbol, path);
    return indices.every((index, dim) => element[dim] === index);
  });
  if (
    waves.some(
      ({ path }) => JSON.stringify(path) === JSON.stringify(snapshot?.selected),
    )
  )
    return;
  const path = waves.find((wave) => isDisplayed(wave.path))?.path;
  if (!path) return;
  try {
    const state = await waveform.request("focus", { path });
    if (state && wave === waveIdentity) updateWaveSnapshot(state);
  } catch {
    /* the row may have been removed in Surfer meanwhile */
  }
}
async function addWaves(items: SymbolInfo[], label: string, focus = false) {
  const wave = waveIdentity;
  if (loadingWave || !wave) return notice("请先加载波形文件。", true);
  const paths = [
    ...new Map(
      items
        .flatMap(matchedWaves)
        .map(({ path }) => [JSON.stringify(path), path]),
    ).values(),
  ];
  if (!paths.length) throw Error("没有可加入的已匹配波形信号");
  if (paths.length > 500)
    throw Error(`一次最多加入 500 个信号（当前 ${paths.length}）；请先过滤。`);
  selectSheet("wave");
  let added = 0;
  for (const path of paths) {
    if (isDisplayed(path)) continue;
    const state = await waveform.request("add", { path });
    if (wave !== waveIdentity) return;
    if (state) updateWaveSnapshot(state);
    added++;
  }
  if (focus) {
    const state = await waveform.request("focus", { path: paths[0] });
    if (wave !== waveIdentity) return;
    if (state) updateWaveSnapshot(state);
  }
  notice(
    focus && paths.length === 1
      ? `已定位波形：${pathText(paths[0])}`
      : `${label}：加入 ${added} 个波形信号（已匹配 ${paths.length}）。`,
  );
}
async function addWave() {
  const symbol = currentSymbol;
  if (!symbol) return notice("请先选中要加入波形的信号。", true);
  if (!bindingSummary || loadingWave) return notice("请先加载波形文件。", true);
  const binding = bindingOf(symbol);
  const label = pathText(symbol.path);
  if (binding?.state === "ambiguous")
    return notice(`${label} 有多个无法区分的波形匹配。`, true);
  if (binding?.state === "width_mismatch")
    return notice(`${label} 的源码位宽与波形位宽不一致。`, true);
  if (!matchedWaves(symbol).length)
    return notice(`当前波形文件中没有 ${label} 的记录。`, true);
  await addWaves([symbol], label, true);
}
function clearWave(resetViewer: boolean) {
  waveNavigation++;
  symbolReloadSequence++;
  if (resetViewer) {
    waveform.reset();
    if (hasCustomSurferAppearance(settings)) syncSurferAppearance(settings);
  }
  snapshot = null;
  sourceWaveSelectionKey = "";
  displayedWavePaths.clear();
  lastActivation = 0;
  cursorDirty = false;
  $<HTMLInputElement>("cursor").value = "";
  $("time-status").textContent = "时间单位随波形";
  sourceTargets = undefined;
  symbolDetails.clear();
  bindingSummary = null;
  waveIdentity = null;
  $("wave-state").textContent = "等待波形";
  sourceValues?.schedule();
  bindingCache.clear();
}
async function loadWave(session: any = null) {
  if (!project || loadingWave) return;
  loadingWave = true;
  let replacing = false;
  try {
    const path = $<HTMLInputElement>("wave-path").value.trim();
    const identity = await rpc<WaveIdentity>(manifest, "wave", { path });
    // Invalid paths must leave the last successfully loaded wave usable.
    replacing = true;
    clearWave(false);
    renderSymbols();
    if (currentSymbol) showSelectedSymbol(currentSymbol);
    if (lastTrace) resetTraceResults();
    notice("正在加载 Surfer 波形…");
    const meta: Snapshot = await waveform.request("load", {
      url: waveURL(identity.path),
    });
    bindingSummary = await rpc<BindingSummary>(manifest, "bind", {
      signals: meta.variables,
      store: true,
      waveHash: identity.hash,
    });
    if (bindingSummary.buildId !== project.buildId)
      throw Error("索引已变化，请重新打开工程。");
    waveIdentity = identity;
    symbolDetails.clear();
    replacing = false;
    updateWaveSnapshot(meta);
    lastActivation = meta.activation?.seq ?? 0;
    const matched = bindingSummary.summary.matched ?? 0;
    $("wave-state").textContent =
      `${meta.variables.length} signals · ${matched} 匹配 · ${waveIdentity.provenance}`;
    if (
      $<HTMLInputElement>("search").value.trim() &&
      $<HTMLSelectElement>("search-mode").value === "signal"
    )
      $("search").dispatchEvent(new Event("input"));
    await reloadSymbols();
    // Binding refresh must not navigate away from a traced driver or clear
    // the active trace when the selected symbol lives in another instance.
    if (currentSymbol) {
      const refreshed = await rpc<SymbolInfo | null>(manifest, "symbol", {
        id: currentSymbol.id,
      });
      if (refreshed && refreshed.id === currentSymbol?.id) {
        remember([refreshed]);
        showSelectedSymbol(refreshed);
      }
    }
    const formatTimescale = (ts: any) => {
      if (!ts || typeof ts !== "object") return String(ts ?? "—");
      const units: Record<string, string> = {
        FemtoSeconds: "fs",
        PicoSeconds: "ps",
        NanoSeconds: "ns",
        MicroSeconds: "us",
        MilliSeconds: "ms",
        Seconds: "s",
        None: "tick",
      };
      const u = units[ts.unit] ?? ts.unit ?? "";
      return ts.multiplier ? `${ts.multiplier} ${u}`.trim() : u || "—";
    };
    $("time-status").textContent = `单位 ${formatTimescale(meta.timescale)}`;
    if (session?.waveHash === identity.hash) {
      for (const path of session.displayed ?? [])
        try {
          await waveform.request("add", { path });
        } catch {
          /* removed signals remain explicit in the binding list */
        }
      if (session.cursor !== null && session.cursor !== undefined)
        await waveform.request("cursor", { tick: session.cursor });
      if (session.surferState) {
        await waveform.request("restore", { state: session.surferState });
        if (hasCustomSurferAppearance(settings)) syncSurferAppearance(settings);
      }
      const restored = await waveform.request("snapshot");
      if (restored) updateWaveSnapshot(restored);
    }
    cursorDirty = false;
    $<HTMLInputElement>("cursor").value = snapshot?.cursor ?? "";
    const message =
      identity.provenance === "verified"
        ? "波形已加载，构建身份已验证。"
        : identity.provenance === "mismatch"
          ? "波形与当前构建不一致，已暂停显示源码游标值。请加载同次构建结果。"
          : "外部波形缺少构建记录；路径映射可用，构建身份尚未验证。";
    const needsSignals =
      matched > 0 &&
      !(
        session?.waveHash === identity.hash &&
        (session.displayed?.length || session.surferState)
      );
    notice(
      `${message}${needsSignals ? "选中信号后点「＋波形」即可显示。" : ""}`,
      identity.provenance === "mismatch",
    );
  } catch (error) {
    if (replacing) clearWave(true);
    throw error;
  } finally {
    loadingWave = false;
    sourceValues?.schedule();
  }
}
async function waveSymbol(path: string[]): Promise<SymbolInfo | null> {
  const ids = await rpc<string[]>(manifest, "wave_lookup", { path });
  if (!ids.length) {
    notice(`波形信号暂无源码映射：${pathText(path)}`);
    return null;
  }
  if (ids.length !== 1) {
    notice("该波形对应多个源码符号，请在实例树选择上下文。");
    return null;
  }
  return symbolById(ids[0]);
}
// Double-click on a waveform row (snapped to the nearest edge like the
// cursor): go to what drives the signal, as double-clicking it in source does.
// The static graph cannot tell which driver caused this particular edge, so
// all candidates stay reachable with the Driver ↑/↓ buttons. A signal with no
// static driver (e.g. a top-level input) falls back to its declaration.
async function revealWaveActivation(
  path: string[],
  time: string,
  request: number,
) {
  const navAt = navigation;
  const symbol = await waveSymbol(path);
  if (!symbol || navAt !== navigation || request !== waveNavigation) return;
  await selectSymbol(symbol, false, waveformArrayIndices(symbol, path), path);
  if (request !== waveNavigation || currentSymbol?.id !== symbol.id) return;
  await startTraceNavigation("drivers");
  if (request !== waveNavigation || currentSymbol?.id !== symbol.id) return;
  if (traceNavigation?.origin.id === symbol.id) {
    notice(
      `${pathText(symbol.path)}${currentArrayIndices.map((index) => `[${index}]`).join("")} @ ${time} · Driver 1/${traceNavigation.targets.length}（静态候选；↑/↓ 查看其余）`,
    );
    return;
  }
  if (symbol.location && sourceContextInstance?.id === symbol.instance) {
    await showSource(symbol.location);
    selectSourceSpan(symbol.location);
  }
  notice(
    `${pathText(symbol.path)} @ ${time} · 没有静态 Driver，显示声明 L${symbol.location?.line ?? "?"}`,
  );
}
waveform.onSnapshot = (s) => {
  if (loadingWave || !project || !bindingSummary) return;
  // Name-column focus updates inline array values in place. Only a new
  // double-click in the waveform canvas requests source navigation.
  updateWaveSnapshot(s);
  if (!cursorDirty) $<HTMLInputElement>("cursor").value = s.cursor ?? "";
  const activation = s.activation;
  if (!activation || activation.seq === lastActivation) return;
  lastActivation = activation.seq;
  const request = ++waveNavigation;
  perform(() =>
    revealWaveActivation(activation.path, activation.time, request),
  );
};

function waveformArrayIndices(symbol: SymbolInfo, path: string[]) {
  return arrayIndices(symbol, path, bindingOf(symbol) ?? symbol.binding);
}

function localSymbol(span: TrackableSpan) {
  if (!span.branches || !currentInstance) return span.symbol;
  const path = currentInstance.path;
  const selected = snapshot?.selected ?? [];
  const scope =
    sourceTargets?.preferredBranch(span)?.at(-1)?.path ??
    (selected[0] === "TOP" && path[0] !== "TOP" ? selected.slice(1) : selected);
  const available = Object.entries(span.branches).filter(
    ([, branch]) =>
      !branch.some(
        (part, i) =>
          part !== path[i] &&
          path[i] !== undefined &&
          part.replace(/\[-?\d+\]$/, "") ===
            path[i].replace(/\[-?\d+\]$/, "") &&
          branch.slice(0, i).every((parent, j) => parent === path[j]),
      ),
  );
  return (available.find(([, branch]) =>
    branch.every((part, i) => scope[i] === part),
  ) ??
    available.sort((a, b) =>
      a[1].join(".").localeCompare(b[1].join("."), "en", { numeric: true }),
    )[0])?.[0];
}

function refreshLocalBranches() {
  if (
    !visibleTrackableSpans.some(
      (span) => span.branches && localSymbol(span) !== span.symbol,
    )
  )
    return;
  const previous = visibleTrackableSpans;
  visibleTrackableSpans = previous.map((span) =>
    span.branches ? { ...span, symbol: localSymbol(span) } : span,
  );
  if (activeGenerate && activeGenerateSpans === previous)
    activeGenerateSpans = visibleTrackableSpans;
  sourceTargets = undefined;
  updateSelectedSymbolHighlight();
}

function prepareSourceTargets() {
  const model = editor.getModel();
  if (
    sourceTargets ||
    !model ||
    !activeGenerate ||
    activeGenerateSpans !== visibleTrackableSpans ||
    !currentInstance ||
    !sourceContextInstance
  )
    return;
  const build = () =>
    new SourceTargets(
      model,
      activeGenerate!,
      currentInstance!.path,
      visibleTrackableSpans,
      snapshot?.selected ?? null,
      displayedWavePaths,
      sourceContextInstance!.path,
    );
  sourceTargets = build();
  refreshLocalBranches();
  sourceTargets ??= build();
}

function prepareSourceGenerate() {
  const spans = visibleTrackableSpans;
  const model = editor.getModel();
  const instance = sourceContextInstance;
  if (activeGenerateSpans === spans || !model || !instance || !spans.length)
    return;
  activeGenerateSpans = spans;
  activeGenerate = undefined;
  sourceTargets = undefined;
  const key = `${instance.id}:${currentFile}`;
  let pending = generateCache.get(key);
  if (!pending) {
    pending = rpc<{
      scopes: GenerateScope[];
      macros: Record<number, Record<string, string>>;
    }>(manifest, "source_context", {
      instance: instance.id,
      file: currentFile,
    }).then(
      ({ scopes, macros }) =>
        new SourceGenerate(model, scopes, instance.parameters, macros),
    );
    generateCache.set(key, pending);
  }
  void pending
    .then((generate) => {
      if (spans !== visibleTrackableSpans || model !== editor.getModel())
        return;
      activeGenerate = generate;
      sourceValues?.schedule();
    })
    .catch((error) => {
      console.warn("Unable to read generate scopes", error);
      generateCache.delete(key);
      if (spans === visibleTrackableSpans && model === editor.getModel()) {
        activeGenerate = new SourceGenerate(model, [], instance.parameters, {});
        sourceValues?.schedule();
      }
    });
}

editor.onMouseDown((e) => {
  if (
    e.event.leftButton &&
    e.target.position &&
    currentInstance &&
    currentFile
  ) {
    let p = e.target.position;
    const instanceAtClick = sourceContextInstance?.id ?? currentInstance.id;
    const fileAtClick = currentFile;
    const model = editor.getModel();
    // WebKit's caret hit test can land on the next token, especially when
    // Monaco centers its hit test in the taller row used for cursor values.
    const token = e.event.target.closest(".view-line .trackable-signal");
    const root = token && editor.getDomNode()?.getBoundingClientRect();
    const tokenRect = token?.getBoundingClientRect();
    let marked =
      root && tokenRect
        ? visibleTrackableSpans.find((span) => {
            if (span.file !== fileAtClick || span.name !== token.textContent)
              return false;
            const position = editor.getScrolledVisiblePosition({
              lineNumber: span.line,
              column: span.column,
            });
            return (
              position &&
              Math.abs(root.left + position.left - tokenRect.left) < 2 &&
              tokenRect.top + tokenRect.height / 2 >= root.top + position.top &&
              tokenRect.top + tokenRect.height / 2 <
                root.top + position.top + position.height
            );
          })
        : undefined;
    if (marked) p = new monaco.Position(marked.line, marked.column);
    marked ??= visibleTrackableSpans.find(
      (span) =>
        span.file === fileAtClick &&
        span.line === p.lineNumber &&
        span.column <= p.column &&
        p.column < span.endColumn,
    );
    let arraySelection =
      marked && model ? sourceArraySelection(marked, model) : null;
    if (!marked && model) {
      const offset = model.getOffsetAt(p);
      for (const span of visibleTrackableSpans) {
        if (
          span.kind !== "symbol" ||
          span.file !== fileAtClick ||
          span.line !== p.lineNumber ||
          span.endColumn > p.column
        )
          continue;
        const selection = sourceArraySelection(span, model);
        if (selection?.subscripts.length && selection.end > offset) {
          marked = span;
          arraySelection = selection;
          break;
        }
      }
    }
    const clickKey = marked
      ? `${instanceAtClick}:${fileAtClick}:${marked.line}:${marked.column}:${marked.symbol ?? marked.instance ?? marked.name}:${arraySelection?.subscripts.join("][") ?? ""}`
      : `${instanceAtClick}:${fileAtClick}:${p.lineNumber}:${p.column}`;
    const clickedAt = performance.now();
    const doubleClick =
      e.event.detail >= 2 ||
      Boolean(
        lastSourceClick?.key === clickKey &&
        clickedAt - lastSourceClick.at <= 500,
      );
    lastSourceClick = { key: clickKey, at: clickedAt };
    const sequence = ++sourceClickSequence;
    const navAtClick = navigation;
    perform(async () => {
      if (marked?.kind === "instance" && marked.instance) {
        await selectInstance(marked.instance);
        if (sequence === sourceClickSequence)
          notice(`已进入实例 ${marked.name} · ${marked.definition ?? ""}`);
        return;
      }
      let found: SymbolInfo[];
      if (marked?.symbol) {
        const symbol = await symbolById(marked.symbol);
        found = symbol ? [symbol] : [];
      } else {
        found = await rpc<SymbolInfo[]>(manifest, "resolve", {
          instance: instanceAtClick,
          file: fileAtClick,
          line: p.lineNumber,
          column: p.column,
        });
      }
      if (
        sequence !== sourceClickSequence ||
        navAtClick !== navigation ||
        currentFile !== fileAtClick
      )
        return;
      if (!found.length) {
        const calls = await rpc<any[]>(manifest, "calls", {
          instance: instanceAtClick,
          file: fileAtClick,
          line: p.lineNumber,
          column: p.column,
        });
        if (
          sequence !== sourceClickSequence ||
          navAtClick !== navigation ||
          currentFile !== fileAtClick
        )
          return;
        if (calls.length) {
          renderCalls(calls);
          notice(`调用 ${calls[0].name}：点击“进入定义”查看源码。`);
        }
      }
      if (found.length === 1) {
        const symbol = found[0];
        await selectSymbol(
          symbol,
          false,
          arraySelection
            ? fixedArrayIndices(arraySelection.subscripts, symbol.arrayRanges)
            : [],
        );
        if (
          doubleClick &&
          sequence === sourceClickSequence &&
          currentSymbol?.id === symbol.id
        )
          await startTraceNavigation("drivers");
      } else if (found.length > 1)
        notice("该位置有多个展开符号，请选择具体实例。");
    });
  }
});
editor.addAction({
  id: "yard.toggle-source-wave-values",
  label: "切换源码游标值",
  keybindings: [monaco.KeyCode.KeyX],
  keybindingContext: "editorTextFocus",
  run: () =>
    applySettings(
      { sourceWaveValues: !settings.sourceWaveValues },
      { persist: true },
    ),
});
editor.addAction({
  id: "yard.trace-driver",
  label: "追踪到第一个 Driver",
  keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyD],
  contextMenuGroupId: "navigation",
  contextMenuOrder: 1,
  run: () => perform(() => startTraceNavigation("drivers")),
});
editor.addAction({
  id: "yard.trace-load",
  label: "追踪到第一个 Load",
  keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyL],
  contextMenuGroupId: "navigation",
  contextMenuOrder: 2,
  run: () => perform(() => startTraceNavigation("loads")),
});
editor.addAction({
  id: "yard.add-wave",
  label: "加入当前实例的波形",
  keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyW],
  contextMenuGroupId: "navigation",
  contextMenuOrder: 3,
  run: () => perform(addWave),
});
// On macOS Option+W may report a composed character instead of the letter W.
window.addEventListener(
  "keydown",
  (event) => {
    if (
      event.code !== "KeyW" ||
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (
      !(event.target instanceof HTMLElement) ||
      !event.target.closest("#editor, #symbols")
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void perform(addWave);
  },
  { capture: true },
);
editor.addAction({
  id: "yard.parent-connection",
  label: "上层连接 / 例化位置",
  keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyU],
  contextMenuGroupId: "navigation",
  contextMenuOrder: 4,
  run: () => $("parent-connection").click(),
});
editor.addAction({
  id: "yard.back",
  label: "导航后退",
  keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow],
  run: () => $("back").click(),
});
editor.addAction({
  id: "yard.forward",
  label: "导航前进",
  keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.RightArrow],
  run: () => $("forward").click(),
});
$("open").onclick = () => perform(() => openProject());
$("rebuild").onclick = () => perform(() => openProject(true));
$("simulate").onclick = () => perform(() => openProject(false, true));
$("cancel-job").onclick = () => activeJob?.controller.abort();
$("diagnostics").onclick = () => perform(showDiagnostics);
$("add-wave").onclick = () => perform(addWave);
$("load-wave").onclick = () => {
  if (!busy) perform(() => loadWave());
};
$("cursor").oninput = () => {
  cursorDirty = true;
};
$("go-time").onclick = () =>
  perform(async () => {
    const wave = waveIdentity;
    if (!wave || loadingWave) return;
    const tick = $<HTMLInputElement>("cursor").value;
    if (!/^\d+$/.test(tick) || BigInt(tick) > 0xffff_ffff_ffff_ffffn)
      throw Error("请输入 64 位范围内的非负整数 tick");
    const state: Snapshot | null = await waveform.request("cursor", { tick });
    if (wave !== waveIdentity) return;
    if (state) updateWaveSnapshot(state);
    cursorDirty = false;
    $<HTMLInputElement>("cursor").value = tick;
  });
$("definition").onclick = () =>
  perform(async () => {
    if (currentInstance?.location) await showSource(currentInstance.location);
  });
$("parent-connection").onclick = () =>
  perform(async () => {
    const child = currentInstance;
    if (!child?.parent) return;
    const port = parentConnectionPort();
    if (port && ["INPUT", "OUTPUT", "INOUT"].includes(port.direction)) {
      const connection = await rpc<ParentConnection | null>(
        manifest,
        "parent_connection",
        { id: port.id },
      );
      if (connection) {
        await selectInstance(connection.instance, false);
        if (connection.symbol) await selectSymbol(connection.symbol, false);
        await showSource(connection.location);
        selectSourceSpan(connection.location);
        const target = connection.symbol?.name ?? "连接表达式";
        notice(
          `.${connection.port} → ${target} · 上层连接 L${connection.location.line}`,
        );
        return;
      }
    }

    let parent = await rpc<Instance | null>(manifest, "instance", {
      id: child.parent,
    });
    while (
      parent &&
      !["MODULE", "IFACE"].includes(parent.kind) &&
      parent.parent
    )
      parent = await rpc<Instance | null>(manifest, "instance", {
        id: parent.parent,
      });
    if (!parent) throw Error("当前实例没有可定位的父模块");
    const location = child.instantiation ?? parent.location;
    await selectInstance(parent.id, false);
    if (location) {
      await showSource(location);
      selectSourceSpan(location);
      notice(
        `${child.name} → ${pathText(parent.path)} · 上层例化 L${location.line}`,
      );
    } else notice(`${child.name} → ${pathText(parent.path)}`);
  });
$("files").onchange = () =>
  perform(async () => {
    const file = $<HTMLSelectElement>("files").value;
    const choices = await rpc<Instance[]>(manifest, "file_instances", { file });
    const select = $<HTMLSelectElement>("instance-options");
    select.replaceChildren();
    select.hidden = choices.length < 2;
    if (choices.length) {
      for (const item of choices) {
        const o = document.createElement("option");
        o.value = item.id;
        o.textContent = pathText(item.path);
        select.add(o);
      }
      const matching = choices.find((c) => c.id === currentInstance?.id);
      select.value = (matching ?? choices[0]).id;
      if (!matching) {
        await selectInstance(choices[0].id, false);
        if (choices.length > 1)
          notice("此文件有多个展开实例，请用实例上下文选择器切换。");
      }
    }
    await showSource({ file, line: 1, column: 1, endLine: 1, endColumn: 1 });
  });
$("instance-options").onchange = () =>
  perform(() => selectInstance($<HTMLSelectElement>("instance-options").value));
for (const [id, step] of [
  ["back", -1],
  ["forward", 1],
] as const)
  $(id).onclick = () =>
    perform(async () => {
      const next = historyIndex + step;
      if (next < 0 || next >= history.length) return;
      historyIndex = next;
      const point = history[next];
      await selectInstance(point.instance, false);
      await showSource(point.span, false);
    });
let searchSequence = 0;
let searchTimer: ReturnType<typeof setTimeout>;
$("search").oninput = () => {
  const request = ++searchSequence;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(
    () =>
      perform(async () => {
        if (!project) return;
        const query = $<HTMLInputElement>("search").value.trim();
        if (query && $<HTMLSelectElement>("search-mode").value === "signal") {
          await showSignalSearch(query, 0, request);
          return;
        }
        const results = await rpc<Instance[]>(
          manifest,
          query ? "search" : "children",
          query ? { query } : {},
        );
        if (request !== searchSequence) return;
        $("tree").replaceChildren();
        for (const item of results) await addTree(item, $("tree"));
      }),
    200,
  );
};
$("search-mode").onchange = () => {
  $<HTMLInputElement>("search").placeholder =
    $<HTMLSelectElement>("search-mode").value === "signal"
      ? "全设计搜索信号… (count, tb.u0.cnt*, *.data?)"
      : "搜索实例路径… (tb.u0, *fifo*)";
  $("search").dispatchEvent(new Event("input"));
};
async function showSignalSearch(
  query: string,
  offset: number,
  request: number,
) {
  const result = await rpc<Page<SymbolInfo>>(manifest, "signal_search", {
    query,
    offset,
    limit: 200,
  });
  if (request !== searchSequence) return;
  remember(result.items);
  const tree = $("tree");
  if (!offset) tree.replaceChildren();
  tree.querySelector(":scope > .load-more")?.remove();
  if (!offset) {
    const title = document.createElement("div");
    title.className = "search-summary";
    title.textContent = `信号 · ${result.total}${result.truncated ? "+" : ""} 个匹配`;
    tree.append(title);
  }
  for (const item of result.items) {
    const row = button(
      "",
      () => perform(() => selectSymbol(item, true)),
      "signal-hit",
    );
    row.title = pathText(item.path);
    const status = document.createElement("i");
    status.className =
      bindingOf(item)?.state === "matched" ? "bound" : "unbound";
    const name = document.createElement("span");
    name.textContent = item.name;
    const scope = document.createElement("small");
    scope.textContent = `${pathText(item.path.slice(0, -1))} · ${item.definition ?? ""}`;
    row.append(status, name, scope);
    tree.append(row);
  }
  if (result.nextOffset !== null)
    tree.append(
      button(
        `继续加载（剩余 ${result.total - result.nextOffset}）`,
        () =>
          perform(() => showSignalSearch(query, result.nextOffset!, request)),
        "load-more",
      ),
    );
}
let filterTimer: ReturnType<typeof setTimeout>;
$("symbol-filter").oninput = () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    symbolFilter = $<HTMLInputElement>("symbol-filter").value.trim();
    perform(reloadSymbols);
  }, 150);
};
$("ports-only").onclick = () => {
  portsOnly = !portsOnly;
  $("ports-only").setAttribute("aria-pressed", String(portsOnly));
  $("ports-only").classList.toggle("active", portsOnly);
  perform(reloadSymbols);
};
$("add-visible").onclick = () =>
  perform(() =>
    addWaves(
      symbols,
      sourceContextInstance ? pathText(sourceContextInstance.path) : "实例",
    ),
  );
$("trace-add-waves").onclick = () =>
  perform(async () => {
    if (!lastTrace) return;
    await addWaves(
      Object.values(lastTrace.symbols) as SymbolInfo[],
      `${lastTrace.direction} 追踪`,
    );
  });
const symbolDetails = new Map<string, SymbolInfo>();
async function symbolById(id: string) {
  const cached = symbolDetails.get(id);
  if (cached) return cached;
  const symbol = await rpc<SymbolInfo | null>(manifest, "symbol", { id });
  if (symbol) {
    symbolDetails.set(id, symbol);
    remember([symbol]);
  }
  return symbol;
}
// Hover: declaration facts and waveform binding without leaving the code.
monaco.languages.registerHoverProvider("systemverilog", {
  provideHover: async (model, position) => {
    if (model !== editor.getModel()) return null;
    const span = visibleTrackableSpans.find(
      (item) =>
        item.line === position.lineNumber &&
        item.column <= position.column &&
        position.column < item.endColumn,
    );
    if (!span) return null;
    const range = new monaco.Range(
      span.line,
      span.column,
      span.endLine,
      span.endColumn,
    );
    if (span.kind === "instance")
      return {
        range,
        contents: [
          { value: `**${span.name}** : \`${span.definition ?? ""}\`` },
          { value: "单击进入该实例" },
        ],
      };
    const symbol = await symbolById(span.symbol!).catch((error) => {
      if (error instanceof StaleRequest) return null;
      throw error;
    });
    if (!symbol) return null;
    const binding = bindingOf(symbol);
    const states: Record<string, string> = {
      matched: "✓ 已匹配波形",
      ambiguous: "⚠ 波形匹配有歧义",
      unmapped: "– 没有对应波形",
      width_mismatch: "⚠ 位宽不一致",
    };
    const direction =
      symbol.direction === "NONE" ? "" : `${symbol.direction.toLowerCase()} `;
    const sampled = sourceValues?.description(span);
    return {
      range,
      contents: [
        {
          value: `\`${direction}${symbol.dtype || "logic"}\` **${symbol.name}** · ${symbol.width ?? "?"} bit`,
        },
        { value: `\`${pathText(symbol.path)}\`` },
        ...(sampled ? [{ value: "\`\`\`text\n" + sampled + "\n\`\`\`" }] : []),
        {
          value: `${span.access === "DECL" ? "声明" : span.access} · 声明于 L${symbol.location?.line ?? "?"} · ${binding ? (states[binding.state] ?? binding.state) : "未加载波形"}`,
        },
        { value: "单击选中 · 双击跳到 Driver · Alt+W 加入波形" },
      ],
    };
  },
});
$("save").onclick = () =>
  perform(async () => {
    if (!project || loadingWave || busy) return;
    const owner = project;
    const wave = waveIdentity;
    const state = wave ? await waveform.request("state") : null;
    if (project !== owner || wave !== waveIdentity || loadingWave) return;
    const position = editor.getPosition();
    await rpc(manifest, "session_save", {
      session: {
        buildId: project.buildId,
        instance: currentInstance?.id,
        span:
          position && currentFile
            ? {
                file: currentFile,
                line: position.lineNumber,
                column: position.column,
                endLine: position.lineNumber,
                endColumn: position.column + 1,
              }
            : null,
        wavePath: waveIdentity?.path ?? "",
        waveHash: waveIdentity?.hash,
        displayed: snapshot?.displayed.map((item) => item.path),
        cursor: snapshot?.cursor,
        surferState: state,
      },
    });
    notice("会话已保存：实例、源码位置、信号、游标和视口。");
  });
// Read-only diagnostics used by integration tests and local troubleshooting.
Object.defineProperty(window, "yard", {
  get: () => ({
    project,
    currentInstance,
    sourceContextInstance,
    currentSymbol,
    currentFile,
    snapshot,
    bindings: bindingSummary,
    bindingCache,
    waveIdentity,
    editor,
    settings,
    activeJob: activeJob?.id ?? null,
    pending: pendingWork,
  }),
});
sourceValues = new SourceWaveValues<TrackableSpan>(
  editor,
  () => {
    if (
      settings.sourceWaveValues &&
      currentFile &&
      bindingSummary &&
      !loadingWave &&
      waveIdentity &&
      waveIdentity.provenance !== "mismatch"
    ) {
      if (snapshot?.cursor != null) {
        prepareSourceGenerate();
        prepareSourceTargets();
      }
      return {
        spans: visibleTrackableSpans,
        wave: waveIdentity,
        tick: snapshot?.cursor ?? null,
        instance: currentInstance?.id ?? "",
        selection: JSON.stringify([
          sourceWaveSelectionKey,
          Boolean(activeGenerate),
        ]),
      };
    }
    return null;
  },
  (span): span is TrackableSpan & SourceValueSpan =>
    span.kind === "symbol" &&
    Boolean(span.symbol) &&
    span.line === span.endLine,
  (ids) => rpc<SymbolInfo[]>(manifest, "symbols_by_id", { ids }),
  (span, symbol, read) => sourceTargets?.resolve(span, symbol, read) ?? [],
  (tick, paths) => waveform.request("values", { tick, paths }),
);
const queryManifest = new URLSearchParams(location.search).get("project");
if (queryManifest) $<HTMLInputElement>("manifest").value = queryManifest;
