// A restricted expression parser for HDL selectors. Unsupported syntax or
// unknown operands must never silently select element zero.
type Lookup = (name: string) => number | undefined;

const precedence: Record<string, number> = {
  "|": 1,
  "^": 2,
  "&": 3,
  "<<": 4,
  ">>": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};

function integer(token: string) {
  const text = token.replaceAll("_", "");
  if (/^\d+$/.test(text)) return Number(text);
  const match = /^(\d*)'(s?)([bhod])([\da-f]+)$/i.exec(text);
  if (!match) return NaN;
  const width = Number(match[1] || 32);
  if (width < 1 || width > 1024) return NaN;
  const prefix = (
    { b: "0b", o: "0o", h: "0x", d: "" } as Record<string, string>
  )[match[3].toLowerCase()];
  try {
    const value = BigInt(prefix + match[4]);
    return Number(
      match[2] ? BigInt.asIntN(width, value) : BigInt.asUintN(width, value),
    );
  } catch {
    return NaN;
  }
}

function binary(op: string, a: number, b: number) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return NaN;
  switch (op) {
    case "+":
      return a + b;
    case "-":
      return a - b;
    case "*":
      return a * b;
    case "/":
      return Math.trunc(a / b);
    case "%":
      return a % b;
    case "<<":
      return b < 0 || b > 52 ? NaN : a * 2 ** b;
    case ">>":
      return b < 0 || b > 52 || a < 0 ? NaN : Math.floor(a / 2 ** b);
    case "&":
      return Number(BigInt(a) & BigInt(b));
    case "|":
      return Number(BigInt(a) | BigInt(b));
    case "^":
      return Number(BigInt(a) ^ BigInt(b));
    default:
      return NaN;
  }
}

export function sourceIndex(expression: string, lookup?: Lookup): number {
  if (expression.length > 1024) return NaN;
  const tokens = expression.match(
    /\d*'[sS]?[bhodBHOD][\da-fA-F_]+|\d[\d_]*|`?[a-zA-Z_$][\w$]*|<<|>>|\S/g,
  );
  if (!tokens?.length || tokens.length > 128) return NaN;
  let at = 0;
  function parse(min: number): number {
    const head = tokens![at++];
    let value: number;
    if (!head) return NaN;
    if (head === "(") {
      value = parse(1);
      if (tokens![at++] !== ")") return NaN;
    } else if (head === "+" || head === "-") {
      value = parse(7) * (head === "-" ? -1 : 1);
    } else if (/^[a-zA-Z_$`]/.test(head)) {
      value = lookup?.(head) ?? NaN;
    } else value = integer(head);
    while (at < tokens!.length) {
      const op = tokens![at];
      const priority = precedence[op];
      if (!Number.isInteger(priority) || priority < min) break;
      at++;
      value = binary(op, value, parse(priority + 1));
    }
    return value;
  }
  const result = parse(1);
  return at === tokens.length && Number.isSafeInteger(result) ? result : NaN;
}

export type Bounds = [number, number];

export function fixedArrayIndices(
  subscripts: string[],
  ranges?: Bounds[],
): number[] {
  if (!ranges) return [];
  const indices = subscripts
    .slice(0, ranges.length)
    .map((text) => sourceIndex(text));
  return indices.every((index, dim) => inRange(index, ranges[dim]))
    ? indices
    : [];
}

export function inRange(index: number, [a, b]: Bounds) {
  return (
    Number.isSafeInteger(index) &&
    index >= Math.min(a, b) &&
    index <= Math.max(a, b)
  );
}

export function packedSlice(
  expressions: string[],
  ranges: Bounds[],
  sourceWidth: number,
  lookup: Lookup,
) {
  let offset = 0,
    width = sourceWidth,
    indices = "";
  for (const [dim, text] of expressions.entries()) {
    const bounds = ranges[dim];
    if (!bounds) return null;
    const [left, right] = bounds;
    const step = left < right ? -1 : 1;
    const stride = width / (Math.abs(left - right) + 1);
    if (!Number.isSafeInteger(stride)) return null;
    const parts = text.split(/(\+:|-:|:)/);
    if (
      parts.length > 3 ||
      (parts.length > 1 && dim !== expressions.length - 1)
    )
      return null;
    let first = sourceIndex(parts[0], lookup),
      last = first;
    if (parts.length === 3) {
      const other = sourceIndex(parts[2], lookup);
      if (parts[1] === ":") last = other;
      else {
        if (!(other > 0)) return null;
        const low = parts[1] === "+:" ? first : first - other + 1;
        first = step === 1 ? low + other - 1 : low;
        last = step === 1 ? low : low + other - 1;
      }
    }
    if (
      !inRange(first, bounds) ||
      !inRange(last, bounds) ||
      (first - last) * step < 0
    )
      return null;
    offset += (last - right) * step * stride;
    width = (Math.abs(first - last) + 1) * stride;
    indices += parts.length === 1 ? `[${first}]` : `[${first}:${last}]`;
  }
  return { indices, slice: { offset, width, sourceWidth } };
}
