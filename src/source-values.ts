import type { editor } from "monaco-editor";
import type { Span, SymbolInfo, WaveIdentity } from "./types";

export interface SourceValueSpan extends Span {
  symbol: string;
  name: string;
}

interface SourceValueContext<T> {
  spans: readonly T[];
  wave: WaveIdentity;
  tick: string | null;
  selection: string;
  instance: string;
}

export interface SourceWaveTarget {
  path: string[];
  indices?: string;
  generate?: string;
  preview?: string;
  slice?: { offset: number; width: number; sourceWidth: number };
}

function sliceValue(value: string, slice: SourceWaveTarget["slice"]) {
  if (!slice) return value;
  const { offset, width, sourceWidth } = slice;
  // Surfer returns known values in hex, and four-state values as bit strings.
  const bits = value.startsWith("0b")
    ? value.slice(2)
    : /^[XZ]$/i.test(value)
      ? value
      : BigInt(value).toString(2).padStart(sourceWidth, "0");
  const low = bits.length - offset - width;
  if (low < 0) return null;
  const selected = bits.slice(low, low + width);
  if (width === 1) return selected;
  if (/[^01]/.test(selected)) return `0b${selected}`;
  const hex = BigInt(`0b${selected}`).toString(16).toUpperCase();
  return `0x${hex.padStart(Math.ceil(width / 4), "0")}`;
}

type Sample = { value: string } | { pending: true } | null;
export type ReadIndex = (id: string) => number | undefined;

function numericValue(value: string, width: number, signed?: boolean) {
  if (!/^(?:[01]|0x[\da-f]+|0b[01]+)$/i.test(value)) return undefined;
  const raw = BigInt(value);
  const number = Number(signed ? BigInt.asIntN(width, raw) : raw);
  return Number.isSafeInteger(number) ? number : undefined;
}

interface Anchor<T> {
  span: T;
  left: number;
  top: number;
  width: number;
}

interface ValueEntry {
  value?: string | null;
  attempts: number;
  retryAt: number;
}

const BATCH_SIZE = 128;

export class SourceWaveValues<T extends Span> {
  private readonly layer = document.createElement("div");
  private readonly symbols = new Map<string, SymbolInfo | null>();
  private readonly values = new Map<string, ValueEntry>();
  private readonly lines = new Map<number, (T & SourceValueSpan)[]>();
  private readonly paths = new Map<T, SourceWaveTarget[]>();
  private readonly dynamic = new Set<T>();
  private readonly symbolRetries = new Map<string, number>();
  private spans: readonly T[] | undefined;
  private wave: WaveIdentity | undefined;
  private tick: string | null | undefined;
  private selection: string | undefined;
  private instance: string | undefined;
  private contextVersion = 0;
  private tickVersion = 0;
  private frame: number | null = null;
  private retry: number | undefined;
  private readingSymbols = false;
  private readonly readingTicks = new Set<number>();
  private readonly labels = new Map<T, HTMLSpanElement>();
  private readonly tooltip = document.createElement("div");
  private hovered?: HTMLSpanElement;

  description(span: T) {
    return this.labels.get(span)?.getAttribute("aria-label");
  }

  constructor(
    private readonly editor: editor.IStandaloneCodeEditor,
    private readonly state: () => SourceValueContext<T> | null,
    private readonly isSignal: (span: T) => span is T & SourceValueSpan,
    private readonly fetchSymbols: (ids: string[]) => Promise<SymbolInfo[]>,
    private readonly resolvePath: (
      span: T,
      symbol: SymbolInfo,
      read: ReadIndex,
    ) => SourceWaveTarget[],
    private readonly sample: (
      tick: string,
      paths: string[][],
    ) => Promise<Sample[]>,
  ) {
    this.layer.className = "source-wave-values";
    this.tooltip.className = "source-wave-tooltip";
    this.tooltip.setAttribute("role", "tooltip");
    this.layer.addEventListener("pointerover", ({ target }) => {
      if (target instanceof HTMLSpanElement) {
        this.hovered = target;
        this.showTooltip();
      }
    });
    this.layer.addEventListener("pointerout", () => {
      this.hovered = undefined;
      this.tooltip.remove();
    });
    editor.addOverlayWidget({
      getId: () => "yard.source-wave-values",
      getDomNode: () => this.layer,
      getPosition: () => null,
    });
    editor.onDidScrollChange(this.schedule);
    editor.onDidLayoutChange(this.schedule);
    editor.onDidChangeConfiguration(this.schedule);
    editor.onDidChangeModel(this.schedule);
    editor.onDidChangeHiddenAreas(this.schedule);
  }

  private showTooltip() {
    const label = this.hovered;
    if (!label?.isConnected) {
      this.hovered = undefined;
      this.tooltip.remove();
      return;
    }
    this.tooltip.textContent = label.getAttribute("aria-label");
    this.layer.append(this.tooltip);
    const x = Math.min(
      label.offsetLeft,
      this.layer.clientWidth - this.tooltip.offsetWidth,
    );
    const below = label.offsetTop + label.offsetHeight + 2;
    const height = this.tooltip.offsetHeight;
    const y =
      below + height <= this.layer.clientHeight
        ? below
        : label.offsetTop - height - 2;
    this.tooltip.style.left = `${Math.max(0, x)}px`;
    this.tooltip.style.top = `${Math.max(0, y)}px`;
  }

  schedule = () => {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.render();
    });
  };

  private syncState() {
    const current = this.state();
    if (this.spans !== current?.spans || this.wave !== current?.wave) {
      this.spans = current?.spans;
      this.wave = current?.wave;
      this.contextVersion++;
      this.symbols.clear();
      this.symbolRetries.clear();
      this.lines.clear();
      this.paths.clear();
      for (const span of current?.spans ?? []) {
        if (!this.isSignal(span)) continue;
        const line = this.lines.get(span.line);
        if (line) line.push(span);
        else this.lines.set(span.line, [span]);
      }
      for (const line of this.lines.values())
        line.sort((a, b) => a.column - b.column);
      this.tick = current?.tick;
      this.selection = current?.selection;
      this.instance = current?.instance;
      this.resetValues();
    } else {
      if (
        this.selection !== current?.selection ||
        this.instance !== current?.instance
      ) {
        this.selection = current?.selection;
        this.instance = current?.instance;
        this.paths.clear();
      }
      if (this.tick !== current?.tick) {
        this.tick = current?.tick;
        this.resetValues();
      }
    }
  }

  private resetValues() {
    this.tickVersion++;
    for (const span of this.dynamic) this.paths.delete(span);
    this.dynamic.clear();
    this.values.clear();
    this.labels.clear();
    this.hovered = undefined;
    this.layer.replaceChildren();
  }

  private visibleAnchors() {
    const {
      contentLeft,
      contentWidth,
      height,
      horizontalScrollbarHeight,
      verticalScrollbarWidth,
    } = this.editor.getLayoutInfo();
    const right = contentLeft + contentWidth - verticalScrollbarWidth;
    this.layer.style.left = `${contentLeft}px`;
    this.layer.style.width = `${Math.max(0, right - contentLeft)}px`;
    this.layer.style.height = `${height - horizontalScrollbarHeight}px`;
    const anchors: Anchor<T & SourceValueSpan>[] = [];
    for (const range of this.editor.getVisibleRanges()) {
      for (
        let line = range.startLineNumber;
        line <= range.endLineNumber;
        line++
      ) {
        const candidates = this.lines.get(line) ?? [];
        let next = right;
        for (let index = candidates.length - 1; index >= 0; index--) {
          const span = candidates[index];
          const position = this.editor.getScrolledVisiblePosition({
            lineNumber: line,
            column: span.column,
          });
          if (!position || position.left < contentLeft || position.left >= next)
            continue;
          anchors.push({
            span,
            left: position.left - contentLeft,
            top: position.top,
            width: next - position.left,
          });
          next = position.left;
        }
      }
    }
    return anchors;
  }

  private render() {
    this.syncState();
    clearTimeout(this.retry);
    if (this.tick == null) return;
    const visible = new Set<T>();
    const labels = document.createDocumentFragment();
    const ids = new Set<string>();
    const paths = new Map<string, string[]>();
    let retryAt = Infinity;
    const now = performance.now();

    let previousLine = -1,
      next = Infinity;
    for (const { span, left, top, width } of this.visibleAnchors()) {
      if (previousLine !== span.line) {
        previousLine = span.line;
        next = left + width;
      }
      const symbol = this.symbols.get(span.symbol);
      if (symbol === undefined) {
        if (ids.size < BATCH_SIZE) ids.add(span.symbol);
        next = left;
      }
      if (!symbol) continue;
      let targets = this.paths.get(span);
      if (targets === undefined) {
        let waiting = false;
        targets = this.resolvePath(span, symbol, (id) => {
          this.dynamic.add(span);
          const index = this.symbols.get(id);
          if (index === undefined) {
            waiting = true;
            if (ids.size < BATCH_SIZE) ids.add(id);
          }
          const binding = index?.binding;
          if (
            !index ||
            binding?.state !== "matched" ||
            binding.waves.length !== 1 ||
            index.arrayRanges?.length ||
            binding.method === "array-elements"
          )
            return undefined;
          const { path, width } = binding.waves[0];
          if (!width) return undefined;
          const key = JSON.stringify(path);
          const entry = this.values.get(key);
          if (entry?.value === undefined) {
            waiting = true;
            if (entry && entry.retryAt > now)
              retryAt = Math.min(retryAt, entry.retryAt);
            else if (paths.size < BATCH_SIZE) paths.set(key, path);
          }
          return entry?.value
            ? numericValue(entry.value, width, index.signed)
            : undefined;
        });
        if (!waiting) this.paths.set(span, targets);
        else if (!targets.length) next = left;
      }
      const samples: { display: string; description: string }[] = [];
      for (const { path, indices, generate, slice, preview } of targets) {
        const key = JSON.stringify(path);
        const entry = this.values.get(key);
        if (entry?.value === undefined) {
          if ((!entry || entry.retryAt <= now) && paths.size < BATCH_SIZE)
            paths.set(key, path);
          else if (entry && entry.retryAt > now)
            retryAt = Math.min(retryAt, entry.retryAt);
        } else if (entry.value !== null) {
          const value = sliceValue(entry.value, slice);
          if (value === null) continue;
          samples.push({
            display: `${preview ? "≈" : ""}${indices ? `${indices}=${value}` : value}`,
            description: `${span.name}${indices ?? ""} = ${value}${generate ? ` (${generate})` : ""}${preview ? ` · 首轮预览 (${preview})` : ""}\n${path.join(".").replaceAll(".[", "[")} @ ${this.tick}`,
          });
        }
      }
      // Reserve a pending neighbor's column before showing a long value.
      // Once known to be unmapped it can give this space back.
      if (
        !samples.length &&
        targets.some(
          ({ path }) =>
            this.values.get(JSON.stringify(path))?.value === undefined,
        )
      )
        next = left;
      if (samples.length) {
        const label = this.labels.get(span) ?? document.createElement("span");
        label.className = "source-wave-value";
        label.style.left = `${left}px`;
        label.style.top = `calc(${top}px + var(--source-code-height))`;
        label.style.maxWidth = `${Math.max(0, next - left - 2)}px`;
        next = left;
        label.dataset.line = String(span.line);
        label.dataset.column = String(span.column);
        label.dataset.signal = span.name;
        label.toggleAttribute(
          "data-preview",
          samples[0].display.startsWith("≈"),
        );
        label.toggleAttribute("data-unknown", /[XZ]/.test(samples[0].display));
        const title = samples.map(({ description }) => description).join("\n");
        const text = samples.map(({ display }) => display).join(" · ");
        if (label.getAttribute("aria-label") !== title)
          label.setAttribute("aria-label", title);
        if (label.textContent !== text) label.textContent = text;
        visible.add(span);
        if (!this.labels.has(span)) {
          this.labels.set(span, label);
          labels.append(label);
        }
      }
    }
    for (const [span, label] of this.labels) {
      if (visible.has(span)) continue;
      label.remove();
      this.labels.delete(span);
    }
    if (labels.childElementCount) this.layer.append(labels);
    if (this.hovered) this.showTooltip();
    // Let the new cursor overtake a slow sample, but bound the queue while
    // scrubbing. The tick version also changes on source or waveform reload.
    if (
      this.readingSymbols ||
      this.readingTicks.has(this.tickVersion) ||
      this.readingTicks.size >= 2
    )
      return;
    if (paths.size) void this.readValues(this.tick, paths);
    else if (ids.size) void this.readSymbols([...ids]);
    else if (Number.isFinite(retryAt))
      this.retry = window.setTimeout(this.schedule, Math.max(0, retryAt - now));
  }

  private async readSymbols(ids: string[]) {
    this.readingSymbols = true;
    const version = this.contextVersion;
    try {
      const fetched = await this.fetchSymbols(ids);
      this.syncState();
      if (version !== this.contextVersion) return;
      for (const id of ids) this.symbols.set(id, null);
      for (const symbol of fetched) this.symbols.set(symbol.id, symbol);
    } catch (error) {
      this.syncState();
      if (version === this.contextVersion) {
        console.warn("Unable to read source waveform bindings", error);
        for (const id of ids) {
          const attempts = (this.symbolRetries.get(id) ?? 0) + 1;
          this.symbolRetries.set(id, attempts);
          if (attempts >= 3) this.symbols.set(id, null);
        }
      }
    } finally {
      this.readingSymbols = false;
      this.schedule();
    }
  }

  private async readValues(tick: string, paths: Map<string, string[]>) {
    const version = this.tickVersion;
    this.readingTicks.add(version);
    let samples: Sample[] = [];
    try {
      samples = await this.sample(tick, [...paths.values()]);
    } catch (error) {
      console.warn("Unable to sample source waveform values", error);
    } finally {
      this.syncState();
      if (version === this.tickVersion) {
        let index = 0;
        for (const key of paths.keys()) {
          const sample = samples[index++];
          const attempts = (this.values.get(key)?.attempts ?? 0) + 1;
          const retry =
            sample === undefined
              ? attempts < 3
              : sample && "pending" in sample && attempts < 30;
          this.values.set(key, {
            attempts,
            retryAt: retry ? performance.now() + 180 : 0,
            value: retry
              ? undefined
              : sample && "value" in sample
                ? sample.value
                : null,
          });
        }
      }
      this.readingTicks.delete(version);
      this.schedule();
    }
  }
}
