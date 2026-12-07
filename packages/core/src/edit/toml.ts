/**
 * Format-preserving TOML edits for owned keys.
 *
 * The editor scans statements with their byte ranges, changes only the value of an
 * owned assignment (keeping its key spelling, indentation and trailing comment), and
 * inserts or removes whole owned statements. Everything else is copied unchanged,
 * including comments, blank lines, CRLF line endings, inline tables and arrays of
 * tables. Each edit is verified by parsing the result: the document must equal the
 * original with only the requested operations applied, or the edit fails closed.
 */
import { Effect } from "effect";
import {
  ConfigEditError,
  deepEqual,
  deleteIn,
  fail,
  getIn,
  lineEnding,
  pruneEmpty,
  setIn,
} from "./shared.js";

export type TomlScalar = string | number | boolean;
export type TomlValue = TomlScalar | ReadonlyArray<TomlScalar>;
export type TomlOperation =
  | { readonly op: "set"; readonly path: ReadonlyArray<string>; readonly value: TomlValue }
  /** Removes an assignment, or a table with its subtables, in any layout. */
  | { readonly op: "delete"; readonly path: ReadonlyArray<string> };

interface Table {
  readonly path: ReadonlyArray<string>;
  readonly array: boolean;
}
interface Header extends Table {
  readonly kind: "header";
  readonly start: number;
  readonly end: number;
}
interface Assignment {
  readonly kind: "assignment";
  readonly start: number;
  readonly end: number;
  readonly indent: string;
  readonly table: Table;
  readonly key: ReadonlyArray<string>;
  readonly path: ReadonlyArray<string>;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly inline: boolean;
}
interface Trivia {
  readonly kind: "trivia";
  readonly start: number;
  readonly end: number;
  readonly blank: boolean;
  readonly table: Table;
}
type Statement = Header | Assignment | Trivia;

const BARE = /^[A-Za-z0-9_-]+$/;
const ROOT: Table = { path: [], array: false };
const same = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((segment, index) => segment === right[index]);
const startsWith = (path: ReadonlyArray<string>, prefix: ReadonlyArray<string>) =>
  prefix.length <= path.length && prefix.every((segment, index) => segment === path[index]);

class Scanner {
  index = 0;
  constructor(readonly text: string) {}
  c() {
    return this.text[this.index];
  }
  unsupported(): never {
    return fail("Unsupported TOML layout; edit this file manually.");
  }
  spaces() {
    while (this.c() === " " || this.c() === "\t") this.index++;
  }
  atLineEnd() {
    return (
      this.index >= this.text.length ||
      this.c() === "\n" ||
      this.text.startsWith("\r\n", this.index)
    );
  }
  lineEnd() {
    this.spaces();
    if (this.c() === "#") while (!this.atLineEnd()) this.index++;
    if (this.index >= this.text.length) return;
    if (this.c() === "\n") this.index++;
    else if (this.text.startsWith("\r\n", this.index)) this.index += 2;
    else this.unsupported();
  }
  /** Whitespace, newlines and comments inside arrays and inline tables. */
  gap() {
    while (this.index < this.text.length) {
      if (" \t\r\n".includes(this.c()!)) this.index++;
      else if (this.c() === "#") while (!this.atLineEnd()) this.index++;
      else break;
    }
  }
  basicString(): string {
    const start = this.index++;
    while (this.c() !== '"') {
      if (this.c() === "\\") this.index++;
      if (this.index >= this.text.length || this.c() === "\n") this.unsupported();
      this.index++;
    }
    this.index++;
    return decodeBasic(this.text.slice(start + 1, this.index - 1));
  }
  literalString(): string {
    const end = this.text.indexOf("'", this.index + 1);
    const newline = this.text.indexOf("\n", this.index + 1);
    if (end < 0 || (newline >= 0 && newline < end)) this.unsupported();
    const value = this.text.slice(this.index + 1, end);
    this.index = end + 1;
    return value;
  }
  multiline(quote: string) {
    this.index += 3;
    while (true) {
      if (this.index >= this.text.length) this.unsupported();
      if (quote === '"' && this.c() === "\\") {
        this.index += 2;
        continue;
      }
      if (this.text.startsWith(quote.repeat(3), this.index)) {
        this.index += 3;
        for (let extra = 0; extra < 2 && this.c() === quote; extra++) this.index++;
        return;
      }
      this.index++;
    }
  }
  key(): string[] {
    const segments: string[] = [];
    while (true) {
      this.spaces();
      if (this.c() === '"') segments.push(this.basicString());
      else if (this.c() === "'") segments.push(this.literalString());
      else {
        const start = this.index;
        while (this.index < this.text.length && /[A-Za-z0-9_-]/.test(this.c()!)) this.index++;
        if (start === this.index) this.unsupported();
        segments.push(this.text.slice(start, this.index));
      }
      this.spaces();
      if (this.c() !== ".") return segments;
      this.index++;
    }
  }
  value(nested = false): boolean {
    const char = this.c();
    if (this.text.startsWith('"""', this.index)) this.multiline('"');
    else if (this.text.startsWith("'''", this.index)) this.multiline("'");
    else if (char === '"') this.basicString();
    else if (char === "'") this.literalString();
    else if (char === "[") {
      this.index++;
      while (true) {
        this.gap();
        if (this.c() === "]") {
          this.index++;
          break;
        }
        if (this.index >= this.text.length) this.unsupported();
        this.value(true);
        this.gap();
        if (this.c() === ",") this.index++;
        else if (this.c() !== "]") this.unsupported();
      }
    } else if (char === "{") {
      this.index++;
      while (true) {
        this.gap();
        if (this.c() === "}") {
          this.index++;
          break;
        }
        if (this.index >= this.text.length) this.unsupported();
        this.key();
        if (this.c() !== "=") this.unsupported();
        this.index++;
        this.gap();
        this.value(true);
        this.gap();
        if (this.c() === ",") this.index++;
        else if (this.c() !== "}") this.unsupported();
      }
      return true;
    } else {
      const start = this.index;
      const stop = nested ? /[,\]}#\r\n]/ : /[#\r\n]/;
      while (this.index < this.text.length && !stop.test(this.c()!)) this.index++;
      while (this.index > start && /[ \t]/.test(this.text[this.index - 1]!)) this.index--;
      if (start === this.index) this.unsupported();
    }
    return false;
  }
}

function decodeBasic(raw: string): string {
  return raw.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (_, escape: string) => {
    const simple: Record<string, string> = {
      b: "\b",
      t: "\t",
      n: "\n",
      f: "\f",
      r: "\r",
      e: "\x1b",
      '"': '"',
      "\\": "\\",
    };
    if (escape[0] === "u" || escape[0] === "U")
      return String.fromCodePoint(Number.parseInt(escape.slice(1), 16));
    return simple[escape] ?? fail("Unsupported TOML string escape; edit this file manually.");
  });
}

function scan(text: string): Statement[] {
  const scanner = new Scanner(text);
  const statements: Statement[] = [];
  let table: Table = ROOT;
  while (scanner.index < text.length) {
    const start = scanner.index;
    scanner.spaces();
    const indent = text.slice(start, scanner.index);
    if (scanner.atLineEnd() || scanner.c() === "#") {
      const blank = scanner.c() !== "#";
      scanner.lineEnd();
      statements.push({ kind: "trivia", start, end: scanner.index, blank, table });
    } else if (scanner.c() === "[") {
      const array = text.startsWith("[[", scanner.index);
      scanner.index += array ? 2 : 1;
      const path = scanner.key();
      if (!text.startsWith(array ? "]]" : "]", scanner.index)) scanner.unsupported();
      scanner.index += array ? 2 : 1;
      scanner.lineEnd();
      table = { path, array };
      statements.push({ kind: "header", start, end: scanner.index, path, array });
    } else {
      const key = scanner.key();
      if (scanner.c() !== "=") scanner.unsupported();
      scanner.index++;
      scanner.spaces();
      const valueStart = scanner.index;
      const inline = scanner.value();
      const valueEnd = scanner.index;
      scanner.lineEnd();
      statements.push({
        kind: "assignment",
        start,
        end: scanner.index,
        indent,
        table,
        key,
        path: [...table.path, ...key],
        valueStart,
        valueEnd,
        inline,
      });
    }
  }
  return statements;
}

const quoteKey = (segment: string) => (BARE.test(segment) ? segment : basic(segment));
const basic = (value: string) =>
  `"${value.replace(/[\\"\u0000-\u001f\u007f]/g, char => {
    const named: Record<string, string> = {
      "\\": "\\\\",
      '"': '\\"',
      "\b": "\\b",
      "\t": "\\t",
      "\n": "\\n",
      "\f": "\\f",
      "\r": "\\r",
    };
    return named[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  })}"`;

export const formatTomlValue = (value: TomlValue): string => {
  if (typeof value === "string") return basic(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return fail("Only finite numbers can be written to TOML.");
    return Number.isInteger(value)
      ? String(value)
      : String(value).includes(".") || String(value).includes("e")
        ? String(value)
        : `${value}.0`;
  }
  return `[${value.map(formatTomlValue).join(", ")}]`;
};

const parse = (text: string): unknown => {
  try {
    return Bun.TOML.parse(text);
  } catch {
    return fail("The TOML file could not be parsed; inspect it locally.");
  }
};

const splice = (text: string, start: number, end: number, insert: string) =>
  text.slice(0, start) + insert + text.slice(end);

function applySet(text: string, path: ReadonlyArray<string>, value: TomlValue): string {
  if (path.length === 0) return fail("A TOML key path cannot be empty.");
  const statements = scan(text);
  const assignments = statements.filter(
    (statement): statement is Assignment => statement.kind === "assignment",
  );
  const headers = statements.filter(
    (statement): statement is Header => statement.kind === "header",
  );
  if (
    headers.some(header => header.array && startsWith(path, header.path)) ||
    assignments.some(row => row.table.array && startsWith(path, row.table.path))
  ) {
    return fail(`${path.join(".")} is inside an array of tables; edit this file manually.`);
  }
  const existing = assignments.filter(row => same(row.path, path));
  if (existing.length > 1) return fail(`${path.join(".")} is assigned more than once.`);
  if (existing.length === 1) {
    const row = existing[0]!;
    if (row.inline) return fail(`${path.join(".")} is an inline table; edit this file manually.`);
    return splice(text, row.valueStart, row.valueEnd, formatTomlValue(value));
  }
  if (assignments.some(row => row.path.length < path.length && startsWith(path, row.path))) {
    return fail(`${path.slice(0, -1).join(".")} is defined inline; edit this file manually.`);
  }
  const eol = lineEnding(text);
  const parent = path.slice(0, -1);
  const line = (table: ReadonlyArray<string>, indent: string) =>
    `${indent}${path.slice(table.length).map(quoteKey).join(".")} = ${formatTomlValue(value)}${eol}`;
  const sectionEnd = (from: number) => {
    // The last assignment of the section that starts at statement `from` (or the header).
    let last = statements[from]!;
    for (
      let index = from + 1;
      index < statements.length && statements[index]!.kind !== "header";
      index++
    ) {
      if (statements[index]!.kind === "assignment") last = statements[index]!;
    }
    return last;
  };
  const after = (statement: Statement, insert: string) => {
    const prefix = statement.end === text.length && !/\n$/.test(text) && text.length > 0 ? eol : "";
    return splice(text, statement.end, statement.end, prefix + insert);
  };

  // An explicit [parent] table (or the root table): append after its last assignment.
  const ownIndex =
    parent.length === 0
      ? -1
      : statements.findIndex(row => row.kind === "header" && !row.array && same(row.path, parent));
  if (parent.length === 0 || ownIndex >= 0) {
    const last =
      parent.length === 0
        ? assignments.filter(row => row.table === ROOT).at(-1)
        : sectionEnd(ownIndex);
    if (last) return after(last, line(parent, last.kind === "assignment" ? last.indent : ""));
    // No root assignments: insert at the top, separated from a following table.
    const next = statements.find(row => row.kind !== "trivia" || !row.blank);
    return line([], "") + (next?.kind === "header" ? eol : "") + text;
  }
  // Dotted keys already define the parent inside some table: add another dotted key next to them.
  const dotted = assignments.filter(
    row =>
      row.table.path.length < parent.length && startsWith(row.path, parent) && !row.table.array,
  );
  if (dotted.length) {
    const last = dotted.at(-1)!;
    return after(last, line(last.table.path, last.indent));
  }
  // A new [parent] table: before its first subtable, else after its closest relative, else at the end.
  const block = `[${parent.map(quoteKey).join(".")}]${eol}${line(parent, "")}`;
  const descendant = statements.findIndex(
    row => row.kind === "header" && startsWith(row.path, parent),
  );
  if (descendant >= 0)
    return splice(text, statements[descendant]!.start, statements[descendant]!.start, block + eol);
  let best = -1,
    bestShared = 0;
  statements.forEach((row, index) => {
    if (row.kind !== "header") return;
    let shared = 0;
    while (shared < parent.length - 1 && row.path[shared] === parent[shared]) shared++;
    if (shared > 0 && shared >= bestShared) {
      best = index;
      bestShared = shared;
    }
  });
  if (best >= 0) return after(sectionEnd(best), eol + block);
  const trimmed = text.replace(/(?:\r?\n)+$/, "");
  return trimmed.length === 0 ? block : `${trimmed}${eol}${eol}${block}`;
}

function applyDelete(text: string, path: ReadonlyArray<string>): string {
  const statements = scan(text);
  const removals: Array<[number, number]> = [];
  statements.forEach((row, index) => {
    if (
      row.kind === "assignment" &&
      startsWith(row.path, path) &&
      !startsWith(row.table.path, path) &&
      !row.table.array
    ) {
      removals.push([row.start, row.end]);
    } else if (row.kind === "header" && startsWith(row.path, path)) {
      if (row.array) fail(`${path.join(".")} is an array of tables; edit this file manually.`);
      // The header, its assignments and directly following blank lines; trailing
      // comments may introduce the next table and are kept.
      let end = row.end;
      for (
        let next = index + 1;
        next < statements.length && statements[next]!.kind !== "header";
        next++
      ) {
        if (statements[next]!.kind === "assignment") end = statements[next]!.end;
      }
      let after = statements.findIndex(candidate => candidate.start === end);
      while (
        after >= 0 &&
        after < statements.length &&
        statements[after]!.kind === "trivia" &&
        (statements[after] as Trivia).blank
      ) {
        end = statements[after]!.end;
        after++;
      }
      removals.push([row.start, end]);
    } else if (
      row.kind === "assignment" &&
      row.inline &&
      startsWith(path, row.path) &&
      row.path.length < path.length
    ) {
      fail(`${path.join(".")} is inside an inline table; edit this file manually.`);
    }
  });
  let result = text;
  for (const [start, end] of removals.sort((left, right) => right[0] - left[0]))
    result = splice(result, start, end, "");
  // A removed final table should not leave trailing blank lines behind.
  if (removals.some(([, end]) => end === text.length)) {
    const trimmed = result.replace(/(?:\r?\n)+$/, "");
    result = trimmed.length ? trimmed + lineEnding(text) : "";
  }
  return result;
}

/** Apply operations to TOML text; unchanged values leave the text byte-identical. */
export const editToml = (
  text: string,
  operations: ReadonlyArray<TomlOperation>,
): Effect.Effect<string, ConfigEditError> =>
  Effect.try({
    try: () => {
      const original = parse(text);
      let expected = original;
      let result = text;
      for (const operation of operations) {
        const current = parse(result);
        if (operation.op === "set") {
          if (deepEqual(getIn(current, operation.path), operation.value)) continue;
          result = applySet(result, operation.path, operation.value);
          expected = setIn(expected, operation.path, operation.value);
        } else {
          if (getIn(current, operation.path) === undefined) continue;
          result = applyDelete(result, operation.path);
          expected = deleteIn(expected, operation.path);
        }
      }
      if (!deepEqual(pruneEmpty(parse(result)), pruneEmpty(expected)))
        fail("A TOML edit would change unowned content; edit this file manually.");
      return result;
    },
    catch: error =>
      error instanceof ConfigEditError
        ? error
        : new ConfigEditError({ message: "Could not edit the TOML file." }),
  });

/** Parse TOML text, failing without echoing its contents. */
export const parseToml = (text: string): Effect.Effect<Record<string, unknown>, ConfigEditError> =>
  Effect.try({
    try: () => parse(text) as Record<string, unknown>,
    catch: error => error as ConfigEditError,
  });
