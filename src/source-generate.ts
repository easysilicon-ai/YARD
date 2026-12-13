import type { editor } from "monaco-editor";
import { sourceIndex } from "./source-index";
import type { Span } from "./types";

export interface GenerateScope {
  path: string[];
  location: Span;
}

interface Loop {
  variable: string;
  start: number;
  end: number;
  branches: GenerateScope[];
}

interface GenerateBinding {
  loop: Loop;
  index: number;
  path: string[];
}

interface ProceduralLoop {
  variable: string;
  start: number;
  body: number;
  end: number;
  preview?: { initial: string; comparison: string; limit: string };
}

function indexedScope(name: string) {
  return /^(.+)\[(-?\d+)\]$/.exec(name);
}

function isOtherIteration(branch: string[], context: string[]) {
  const level = branch.length - 1;
  // A branch selection only constrains iterations of that same loop.
  return (
    context[level] !== undefined &&
    context[level] !== branch[level] &&
    indexedScope(context[level])?.[1] === indexedScope(branch[level])?.[1] &&
    branch.slice(0, level).every((part, index) => part === context[index])
  );
}

export class SourceGenerate {
  private readonly loops: Loop[] = [];
  private readonly proceduralLoops: ProceduralLoop[] = [];

  constructor(
    private readonly model: editor.ITextModel,
    scopes: GenerateScope[],
    private readonly parameters: Record<string, string>,
    private readonly macros: Record<number, Record<string, string>>,
  ) {
    const source = model.getValue();
    const tokens = [
      ...source.matchAll(
        /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|\\\S+|[\w$]+|[^\s]/g,
      ),
    ].filter(([token]) => !token.startsWith("//") && !token.startsWith("/*"));
    const ends = new Map<number, number>();
    const begins: number[] = [];
    for (const [index, [token]] of tokens.entries()) {
      if (token === "begin") begins.push(index);
      if (token === "end" && begins.length) ends.set(begins.pop()!, index);
    }
    const procedures = [...ends].filter(([begin]) => {
      let head = begin - 1;
      if (tokens[head]?.[0] === "*" && tokens[head - 1]?.[0] === "@") head -= 2;
      else if (tokens[head]?.[0] === ")") {
        let depth = 1;
        while (--head >= 0 && depth) {
          if (tokens[head][0] === ")") depth++;
          if (tokens[head][0] === "(" && --depth === 0) break;
        }
        if (tokens[--head]?.[0] === "@") head--;
      }
      return /^(always(?:_comb|_ff|_latch)?|initial|final)$/.test(
        tokens[head]?.[0] ?? "",
      );
    });
    for (let index = 0; index < tokens.length; index++) {
      if (tokens[index][0] !== "for" || tokens[index + 1]?.[0] !== "(")
        continue;
      let initializer = index + 2;
      if (/^(genvar|int|integer)$/.test(tokens[initializer]?.[0] ?? ""))
        initializer++;
      const variable = tokens[initializer]?.[0];
      if (
        !/^[a-zA-Z_$][\w$]*$/.test(variable ?? "") ||
        tokens[initializer + 1]?.[0] !== "="
      )
        continue;
      let depth = 1;
      let body = index + 2;
      for (; body < tokens.length && depth; body++) {
        if (tokens[body][0] === "(") depth++;
        if (tokens[body][0] === ")") depth--;
      }
      let endIndex = ends.get(body);
      if (endIndex === undefined) {
        endIndex = body;
        while (endIndex < tokens.length && tokens[endIndex][0] !== ";")
          endIndex++;
        if (endIndex === tokens.length) continue;
      }
      const name =
        tokens[body + 1]?.[0] === ":" ? tokens[body + 2]?.[0] : undefined;
      const start = tokens[body].index;
      const end = tokens[endIndex].index;
      const procedural = procedures.some(
        ([begin, finish]) => begin < index && index < finish,
      );
      const branches = scopes.filter((scope) => {
        const base = indexedScope(scope.path.at(-1)!)?.[1];
        if (!base || (name ? base !== name : !/^genblk\d+$/.test(base)))
          return false;
        const offset = model.getOffsetAt({
          lineNumber: scope.location.line,
          column: scope.location.column,
        });
        return offset >= tokens[index].index && offset <= end;
      });
      if (!procedural && branches.length) {
        // An unnamed nested loop also lies in the outer source range.
        const level = branches.reduce(
          (n, b) => Math.min(n, b.path.length),
          Infinity,
        );
        this.loops.push({
          variable,
          start,
          end,
          branches: branches.filter((b) => b.path.length === level),
        });
        continue;
      }
      if (tokens[index + 2][0] === "genvar") continue;
      // The dumped counter is generally its value *after* the last iteration.
      // Even for unrecognized loops never use that value as a subscript.
      const loop: ProceduralLoop = {
        variable,
        start: tokens[index].index,
        body: start,
        end,
      };
      this.proceduralLoops.push(loop);
      const header = tokens
        .slice(initializer, body - 1)
        .map(([part]) => part)
        .join("");
      const match =
        /^([\w$]+)=([^;]+);\1(>=|<=|<|>)([^;]+);(?:\1=\1[+-]1|\1(?:\+\+|--)|(?:\+\+|--)\1|\1[+-]=1)$/.exec(
          header,
        );
      if (
        match &&
        !tokens.slice(body, endIndex).some(([part], offset) => {
          if (part !== variable) return false;
          const at = body + offset;
          const next = tokens[at + 1]?.[0],
            after = tokens[at + 2]?.[0],
            before = tokens[at - 1]?.[0];
          return (
            (next === "=" && after !== "=") ||
            (/^[+\-*/%&|^<]$/.test(next ?? "") &&
              (after === "=" || after === next)) ||
            ((before === "+" || before === "-") &&
              tokens[at - 2]?.[0] === before)
          );
        })
      )
        loop.preview = {
          initial: match[2],
          comparison: match[3],
          limit: match[4],
        };
    }
  }

  isProceduralCounter(span: Span, name: string) {
    const offset = this.model.getOffsetAt({
      lineNumber: span.line,
      column: span.column,
    });
    return this.proceduralLoops.some(
      (loop) =>
        loop.variable === name && loop.start <= offset && offset < loop.end,
    );
  }

  lookup(
    span: Span,
    environment: GenerateEnvironment,
    runtime?: (name: string) => number | undefined,
  ) {
    const offset = this.model.getOffsetAt({
      lineNumber: span.line,
      column: span.column,
    });
    const counters = new Map<string, number>();
    const used = new Map<string, number>();
    const constant = (name: string) => {
      if (name.startsWith("`"))
        return sourceIndex(this.macros[span.line]?.[name.slice(1)] ?? "");
      if (counters.has(name)) return counters.get(name);
      for (let i = environment.length - 1; i >= 0; i--) {
        if (environment[i].loop.variable === name) return environment[i].index;
      }
      if (Object.hasOwn(this.parameters, name))
        return sourceIndex(this.parameters[name]);
      return undefined;
    };
    for (const loop of this.proceduralLoops) {
      if (offset < loop.start || offset >= loop.end) continue;
      let value = NaN;
      if (loop.preview && offset >= loop.body) {
        const { initial, comparison, limit } = loop.preview;
        const start = sourceIndex(initial, constant),
          end = sourceIndex(limit, constant);
        if (
          comparison === "<"
            ? start < end
            : comparison === "<="
              ? start <= end
              : comparison === ">"
                ? start > end
                : start >= end
        )
          value = start;
      }
      counters.set(loop.variable, value);
    }
    return {
      get: (name: string) => {
        const value = constant(name);
        if (value !== undefined && counters.has(name)) used.set(name, value);
        return value ?? runtime?.(name);
      },
      preview: () =>
        [...used].map(([name, value]) => `${name}=${value}`).join(", "),
    };
  }

  private activeLoops(span: Span) {
    const offset = this.model.getOffsetAt({
      lineNumber: span.line,
      column: span.column,
    });
    return this.loops.filter(
      ({ start, end }) => start <= offset && offset < end,
    );
  }

  environments(span: Span, instance: string[]) {
    const loops = this.activeLoops(span);
    const innermost = loops.at(-1);
    if (!innermost) return [];
    return innermost.branches
      .flatMap(({ path }) => {
        const bindings: GenerateBinding[] = [];
        for (const loop of loops) {
          const branch =
            loop === innermost
              ? { path }
              : loop.branches.find((candidate) =>
                  candidate.path.every((part, level) => part === path[level]),
                );
          if (!branch) return [];
          const level = branch.path.length - 1;
          if (isOtherIteration(branch.path, instance)) return [];
          bindings.push({
            loop,
            index: Number(indexedScope(path[level])![2]),
            path: branch.path,
          });
        }
        return [bindings];
      })
      .sort((a, b) => {
        for (const [index, binding] of a.entries()) {
          const order = binding.index - b[index].index;
          if (order) return order;
        }
        return 0;
      });
  }
}

export type GenerateEnvironment = GenerateBinding[];

export function matchesGeneratePath(
  environment: GenerateEnvironment,
  path: string[],
) {
  return (
    environment.some((binding) =>
      binding.path.every((part, i) => part === path[i]),
    ) &&
    environment.every(({ path: branch }) => !isOtherIteration(branch, path))
  );
}
