import type { editor } from "monaco-editor";
import type { Span, SymbolInfo, Binding, Wave } from "./types";
import {
  fixedArrayIndices,
  sourceIndex,
  inRange,
  packedSlice,
  type Bounds,
} from "./source-index";
import {
  matchesGeneratePath,
  type GenerateEnvironment,
  type SourceGenerate,
} from "./source-generate";
import type { SourceWaveTarget, ReadIndex } from "./source-values";

export interface TrackableSpan extends Span {
  kind: "symbol" | "instance";
  symbol?: string;
  instance?: string;
  name: string;
  definition?: string;
  access?: string;
  branches?: Record<string, string[]>;
}

function elementIndices(path: string[]) {
  const indices = /(?:\[-?\d+\])+$/.exec(path.join(""));
  return [...(indices?.[0] ?? "").matchAll(/\[(-?\d+)\]/g)].map((m) =>
    Number(m[1]),
  );
}

export function waveformArrayIndices(
  symbol: SymbolInfo,
  path: string[],
  binding?: Binding,
) {
  if (binding?.method !== "array-elements") return [];
  return fixedArrayIndices(
    elementIndices(path).map(String),
    symbol.arrayRanges,
  );
}

const selections = new WeakMap<
  TrackableSpan,
  ReturnType<typeof parseSelection>
>();
export function sourceArraySelection(
  span: TrackableSpan,
  model: editor.ITextModel,
) {
  if (!selections.has(span)) selections.set(span, parseSelection(span, model));
  return selections.get(span);
}

function parseSelection(span: TrackableSpan, model: editor.ITextModel) {
  if (span.kind !== "symbol" || span.access === "DECL") return null;
  const lastLine = Math.min(span.endLine + 16, model.getLineCount());
  const tail = model.getValueInRange({
    startLineNumber: span.endLine,
    startColumn: span.endColumn,
    endLineNumber: lastLine,
    endColumn: model.getLineMaxColumn(lastLine),
  });
  const subscripts: string[] = [];
  let end = 0;
  const skip = /(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*/y;
  while (true) {
    skip.lastIndex = end;
    skip.exec(tail);
    const at = skip.lastIndex;
    if (tail[at] !== "[") break;
    const match = /^\[([^\[\];]*)\]/.exec(tail.slice(at));
    if (!match || subscripts.length === 32)
      return { subscripts, hasMore: true, end: 0 };
    subscripts.push(match[1].replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " "));
    end = at + match[0].length;
  }
  return subscripts.length
    ? {
        subscripts,
        hasMore: false,
        end:
          model.getOffsetAt({
            lineNumber: span.endLine,
            column: span.endColumn,
          }) + end,
      }
    : null;
}

function shapeWidth(ranges: Bounds[]) {
  return ranges.reduce((product, [a, b]) => product * (Math.abs(a - b) + 1), 1);
}
interface Element {
  wave: Wave;
  indices: number[];
}
interface Layout {
  unpacked: Bounds[];
  packed: Bounds[];
  elements: Map<string, Element>;
}

const layouts = new WeakMap<SymbolInfo, Layout>();
function layoutFor(symbol: SymbolInfo) {
  const cached = layouts.get(symbol);
  if (cached) return cached;
  const binding = symbol.binding;
  if (binding?.state !== "matched" || !binding.waves.length) return null;
  const split = binding.method === "array-elements";
  const first = binding.waves[0];
  const dimensions = split ? elementIndices(first.path).length : 0;
  const unpacked = [...(symbol.arrayRanges ?? [])];
  const packed = [...(symbol.packedRanges ?? [])];
  // Some writers dump the outer packed dimension as separate variables.
  while (dimensions > unpacked.length && packed.length)
    unpacked.push(packed.shift()!);
  if (unpacked.length !== dimensions) return null;
  if (!packed.length && first.width)
    packed.push(first.range ?? [first.width - 1, 0]);
  const elements = new Map<string, Element>();
  const width = shapeWidth(packed);
  for (const wave of binding.waves) {
    const indices = split ? elementIndices(wave.path) : [];
    if (
      indices.length !== dimensions ||
      indices.some((n, i) => !inRange(n, unpacked[i]))
    )
      continue;
    if (wave.width && packed.length && wave.width !== width) continue;
    elements.set(indices.join(","), { wave, indices });
  }
  const result = { unpacked, packed, elements };
  layouts.set(symbol, result);
  return result;
}

const format = (indices: number[]) => indices.map((n) => `[${n}]`).join("");
const key = (path: string[]) => JSON.stringify(path);

export class SourceTargets {
  private readonly preferred = new Map<
    GenerateEnvironment[number]["loop"],
    number
  >();
  private readonly environments = new WeakMap<
    TrackableSpan,
    GenerateEnvironment[]
  >();
  private readonly byName = new Map<string, TrackableSpan[]>();
  private readonly selected: string;
  private readonly scope: string[];
  constructor(
    private readonly model: editor.ITextModel,
    private readonly generate: SourceGenerate,
    private readonly instance: string[],
    spans: TrackableSpan[],
    selected: string[] | null,
    private readonly displayed: Set<string>,
    modulePath: string[],
  ) {
    this.selected = key(selected ?? []);
    this.scope =
      selected?.[0] === "TOP" && modulePath[0] !== "TOP"
        ? selected.slice(1)
        : (selected ?? []);
    const base = this.scope[modulePath.length]?.replace(/(?:\[-?\d+\])+$/, "");
    const indices = elementIndices(this.scope);
    const sameModule = modulePath.every((part, i) => part === this.scope[i]);
    const matches: { env: GenerateEnvironment; rank: number }[] = [];
    for (const span of spans) {
      if (!span.symbol) continue;
      const refs = this.byName.get(span.name);
      if (refs) refs.push(span);
      else this.byName.set(span.name, [span]);
      if (!sameModule || !indices.length || span.name !== base) continue;
      const selection = sourceArraySelection(span, model);
      if (
        !selection ||
        selection.hasMore ||
        selection.subscripts.length < indices.length
      )
        continue;
      // A constant occurrence (e.g. a comparison against arr[3]) carries
      // no information about the loop's active iteration.
      for (const env of this.branches(span)) {
        if (
          !env.some(({ loop }) =>
            selection.subscripts
              .slice(0, indices.length)
              .some((text) =>
                text.match(/[a-zA-Z_$][\w$]*/g)?.includes(loop.variable),
              ),
          )
        )
          continue;
        const lookup = generate.lookup(span, env);
        if (
          indices.every(
            (index, i) =>
              sourceIndex(selection.subscripts[i], lookup.get) === index,
          )
        )
          matches.push({ env, rank: span.access === "WR" ? 0 : 1 });
      }
    }
    // Choose one consistent set of loop values for the whole expression.
    // A write to the selected row takes precedence over a neighbor read.
    for (const { env } of matches.sort((a, b) => a.rank - b.rank)) {
      if (
        env.some(
          ({ loop, index }) =>
            this.preferred.has(loop) && this.preferred.get(loop) !== index,
        )
      )
        continue;
      for (const { loop, index } of env) this.preferred.set(loop, index);
    }
  }

  private branches(span: TrackableSpan) {
    let envs = this.environments.get(span);
    if (!envs) {
      envs = this.generate.environments(span, this.instance);
      this.environments.set(span, envs);
    }
    return envs;
  }

  preferredBranch(span: TrackableSpan) {
    const envs = this.branches(span);
    return (
      envs.find((env) => matchesGeneratePath(env, this.scope)) ??
      envs.find(
        (env) =>
          env.some(({ loop }) => this.preferred.has(loop)) &&
          env.every(
            ({ loop, index }) =>
              !this.preferred.has(loop) || this.preferred.get(loop) === index,
          ),
      )
    );
  }

  private runtimeIndex(span: TrackableSpan, name: string, read: ReadIndex) {
    // Only use a semantic reference inside this very selection. A coincidentally
    // named signal in a sibling generate block must not supply its index.
    const end = sourceArraySelection(span, this.model)?.end ?? 0;
    const ref = this.byName.get(name)?.find(
      (item) =>
        (item.line > span.endLine ||
          (item.line === span.endLine && item.column >= span.endColumn)) &&
        this.model.getOffsetAt({
          lineNumber: item.line,
          column: item.column,
        }) < end,
    );
    return ref?.symbol ? read(ref.symbol) : undefined;
  }

  resolve(
    span: TrackableSpan,
    symbol: SymbolInfo,
    read: ReadIndex,
  ): SourceWaveTarget[] {
    const layout = layoutFor(symbol);
    if (
      !layout ||
      symbol.kind === "GENVAR" ||
      this.generate.isProceduralCounter(span, symbol.name)
    )
      return [];
    const { unpacked, packed, elements } = layout;
    const selection = sourceArraySelection(span, this.model);
    if (selection?.hasMore) return [];
    const subscripts = selection?.subscripts ?? [];
    const dims = unpacked.length;
    if (span.access === "DECL" && dims) return [];
    const packedParts = subscripts.slice(dims);
    if (packedParts.length > packed.length) return [];
    const fixed =
      fixedArrayIndices(subscripts, unpacked).length === dims &&
      packedParts.every((part) =>
        part
          .split(/\+:|-:|:/)
          .every((p) => Number.isSafeInteger(sourceIndex(p))),
      );
    const environments = fixed || !subscripts.length ? [] : this.branches(span);
    const preferred = environments.length
      ? this.preferredBranch(span)
      : undefined;
    const candidates = new Map<string, SourceWaveTarget>();
    let linked: SourceWaveTarget | undefined;
    const runtime = (name: string) => this.runtimeIndex(span, name, read);
    for (const environment of environments.length ? environments : [[]]) {
      const lookup = this.generate.lookup(span, environment, runtime);
      const indices = subscripts
        .slice(0, dims)
        .map((text) => sourceIndex(text, lookup.get));
      if (indices.some((n, i) => !inRange(n, unpacked[i]))) continue;
      const prefix = indices.length < dims;
      const matching = prefix
        ? [...elements.values()].filter((item) =>
            indices.every((n, i) => n === item.indices[i]),
          )
        : [elements.get(indices.join(","))];
      for (const item of matching) {
        if (!item) continue;
        const { wave } = item;
        const slice = packedParts.length
          ? packedSlice(packedParts, packed, wave.width ?? 0, lookup.get)
          : null;
        if (packedParts.length && !slice) continue;
        const indexText =
          prefix || !fixed || packedParts.length ? format(item.indices) : "";
        const candidate: SourceWaveTarget = {
          path: wave.path,
          indices: indexText + (slice?.indices ?? ""),
          slice: slice?.slice,
          generate: environment
            .map(({ loop, index }) => `${loop.variable}=${index}`)
            .join(", "),
          preview: lookup.preview(),
        };
        const id = key(wave.path);
        // A single dump row may correspond to many packed bit selects.
        // Keep the first compatible branch per row, never the last iteration.
        if (environment === preferred) {
          linked ??= candidate;
          candidates.set(id, candidate);
        } else if (!candidates.has(id)) candidates.set(id, candidate);
      }
    }
    // A missing row must not silently substitute a different iteration.
    if (preferred && !linked) return [];
    const visible = [...candidates.values()].filter(({ path }) =>
      this.displayed.has(key(path)),
    );
    const primary =
      linked ??
      candidates.get(this.selected) ??
      visible[0] ??
      candidates.values().next().value;
    if (!primary) return [];
    const shown = new Map([[key(primary.path), primary]]);
    for (const target of visible) {
      const id = key(target.path);
      if (!shown.has(id)) shown.set(id, target);
    }
    return [...shown.values()];
  }
}
