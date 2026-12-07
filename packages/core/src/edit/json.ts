/**
 * Format-preserving JSON edits for owned members.
 *
 * Values are replaced in their exact byte range; new members are appended to their
 * object using the separators and indentation already around them; removed members
 * take only their own comma. A document written with two-space indentation (as
 * Python's `json.dumps(indent=2)` and most tools write it) therefore matches a full
 * re-serialization byte for byte, while hand-formatted files keep their layout.
 * Every result is parsed and compared with the expected document.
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

export type JsonPath = ReadonlyArray<string | number>;
export type JsonOperation =
  | { readonly op: "set"; readonly path: JsonPath; readonly value: unknown }
  | { readonly op: "delete"; readonly path: JsonPath };

interface Member {
  readonly key: string;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly value: Node;
}
type Node =
  | {
      readonly type: "object";
      readonly start: number;
      readonly end: number;
      readonly members: ReadonlyArray<Member>;
    }
  | {
      readonly type: "array";
      readonly start: number;
      readonly end: number;
      readonly items: ReadonlyArray<Node>;
    }
  | { readonly type: "scalar"; readonly start: number; readonly end: number };

function parseTree(text: string): Node {
  let index = 0;
  const invalid = (): never => fail("The JSON file could not be parsed; inspect it locally.");
  const space = () => {
    while (index < text.length && " \t\r\n".includes(text[index]!)) index++;
  };
  const string = () => {
    const start = index++;
    while (text[index] !== '"') {
      if (index >= text.length) invalid();
      index += text[index] === "\\" ? 2 : 1;
    }
    index++;
    return { start, end: index, value: JSON.parse(text.slice(start, index)) as string };
  };
  const value = (): Node => {
    space();
    const start = index;
    const char = text[index];
    if (char === "{") {
      index++;
      const members: Member[] = [];
      space();
      if (text[index] === "}") {
        index++;
        return { type: "object", start, end: index, members };
      }
      while (true) {
        space();
        if (text[index] !== '"') invalid();
        const key = string();
        space();
        if (text[index++] !== ":") invalid();
        const item = value();
        members.push({ key: key.value, keyStart: key.start, keyEnd: key.end, value: item });
        space();
        if (text[index] === ",") {
          index++;
          continue;
        }
        if (text[index] === "}") {
          index++;
          return { type: "object", start, end: index, members };
        }
        invalid();
      }
    }
    if (char === "[") {
      index++;
      const items: Node[] = [];
      space();
      if (text[index] === "]") {
        index++;
        return { type: "array", start, end: index, items };
      }
      while (true) {
        items.push(value());
        space();
        if (text[index] === ",") {
          index++;
          continue;
        }
        if (text[index] === "]") {
          index++;
          return { type: "array", start, end: index, items };
        }
        invalid();
      }
    }
    if (char === '"') {
      string();
      return { type: "scalar", start, end: index };
    }
    const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(
      text.slice(index, index + 400),
    );
    if (!match) invalid();
    index += match![0].length;
    return { type: "scalar", start, end: index };
  };
  const root = value();
  space();
  if (index !== text.length) invalid();
  return root;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return fail("The JSON file could not be parsed; inspect it locally.");
  }
};

interface Style {
  readonly unit: string;
  readonly eol: string;
  readonly multiline: boolean;
}

function style(text: string, root: Node): Style {
  const indented = /\n([ \t]+)\S/.exec(text);
  const containers: Node[] = [];
  const walk = (node: Node) => {
    if (node.type === "object") {
      if (node.members.length) containers.push(node);
      node.members.forEach(member => walk(member.value));
    }
    if (node.type === "array") {
      if (node.items.length) containers.push(node);
      node.items.forEach(walk);
    }
  };
  walk(root);
  const multiline =
    containers.length === 0 ||
    containers.some(node => text.slice(node.start, node.end).includes("\n"));
  return {
    unit: indented
      ? indented[1]!.startsWith("\t")
        ? "\t"
        : indented[1]!.length >= 2
          ? " ".repeat(Math.min(indented[1]!.length, 8))
          : "  "
      : "  ",
    eol: lineEnding(text),
    multiline,
  };
}

const lineIndent = (text: string, offset: number) => {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(start))![0];
};

const serialize = (value: unknown, format: Style, indent: string) => {
  if (value === undefined || (typeof value === "number" && !Number.isFinite(value)))
    return fail("Only JSON values can be written.");
  if (!format.multiline) return JSON.stringify(value);
  return JSON.stringify(value, null, format.unit)
    .split("\n")
    .join(format.eol + indent);
};

const splice = (text: string, start: number, end: number, insert: string) =>
  text.slice(0, start) + insert + text.slice(end);

function locate(root: Node, path: JsonPath) {
  let node = root;
  for (const [depth, segment] of path.entries()) {
    if (node.type === "object" && typeof segment === "string") {
      const matches = node.members.filter(member => member.key === segment);
      if (matches.length > 1)
        fail(`Duplicate JSON key ${JSON.stringify(segment)}; edit this file manually.`);
      if (!matches.length) return { node, missing: path.slice(depth) };
      node = matches[0]!.value;
    } else if (node.type === "array" && typeof segment === "number") {
      if (!Number.isInteger(segment) || segment < 0 || segment >= node.items.length)
        return fail("A JSON array index is out of range.");
      node = node.items[segment]!;
    } else {
      return fail(
        `${path.slice(0, depth).join(".") || "The document"} is not a JSON ${typeof segment === "string" ? "object" : "array"}.`,
      );
    }
  }
  return { node, missing: [] as JsonPath };
}

function applySet(text: string, path: JsonPath, value: unknown): string {
  const root = parseTree(text);
  const format = style(text, root);
  const { node, missing } = locate(root, path);
  if (!missing.length)
    return splice(
      text,
      node.start,
      node.end,
      serialize(value, format, lineIndent(text, node.start)),
    );
  if (node.type !== "object" || typeof missing[0] !== "string")
    return fail("A missing JSON container must be an object.");
  const nested = missing.slice(1).reduceRight<unknown>((inner, segment) => {
    if (typeof segment !== "string") return fail("A missing JSON container must be an object.");
    return { [segment]: inner };
  }, value);
  const key = JSON.stringify(missing[0]);
  if (!node.members.length) {
    const base = lineIndent(text, node.start);
    const inner = base + format.unit;
    const body = format.multiline
      ? `{${format.eol}${inner}${key}: ${serialize(nested, format, inner)}${format.eol}${base}}`
      : `{${key}:${serialize(nested, format, "")}}`;
    return splice(text, node.start, node.end, body);
  }
  const last = node.members.at(-1)!;
  const colon = text.slice(last.keyEnd, last.value.start);
  const opening = text.slice(node.start + 1, last.keyStart);
  // A single-line object with one member: follow its colon spacing (`"a": 1` -> `, "b": 2`).
  const separator =
    node.members.length > 1
      ? text.slice(text.indexOf(",", node.members.at(-2)!.value.end) + 1, last.keyStart)
      : opening.includes("\n")
        ? opening
        : colon.includes(" ")
          ? " "
          : "";
  const indent = separator.includes("\n") ? lineIndent(text, last.keyStart) : "";
  return splice(
    text,
    last.value.end,
    last.value.end,
    `,${separator}${key}${colon}${serialize(nested, format, indent)}`,
  );
}

function applyDelete(text: string, path: JsonPath): string {
  const root = parseTree(text);
  const parent = locate(root, path.slice(0, -1));
  const key = path.at(-1);
  if (parent.missing.length || parent.node.type !== "object" || typeof key !== "string")
    return text;
  const members = parent.node.members;
  const index = members.findIndex(member => member.key === key);
  if (index < 0) return text;
  if (members.filter(member => member.key === key).length > 1)
    return fail(`Duplicate JSON key ${JSON.stringify(key)}; edit this file manually.`);
  if (members.length === 1) return splice(text, parent.node.start, parent.node.end, "{}");
  if (index === 0) return splice(text, members[0]!.keyStart, members[1]!.keyStart, "");
  return splice(text, members[index - 1]!.value.end, members[index]!.value.end, "");
}

/** Apply operations to JSON text; unchanged values leave the text byte-identical. */
export const editJson = (
  text: string,
  operations: ReadonlyArray<JsonOperation>,
): Effect.Effect<string, ConfigEditError> =>
  Effect.try({
    try: () => {
      let expected = parse(text);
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
        fail("A JSON edit would change unowned content; edit this file manually.");
      return result;
    },
    catch: error =>
      error instanceof ConfigEditError
        ? error
        : new ConfigEditError({ message: "Could not edit the JSON file." }),
  });

export const parseJson = (text: string): Effect.Effect<unknown, ConfigEditError> =>
  Effect.try({ try: () => parse(text), catch: error => error as ConfigEditError });
