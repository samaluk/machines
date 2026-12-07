import { Schema } from "effect";
import { CliError } from "effect/cli";

/** A structured edit could not be applied without touching unowned content. */
export class ConfigEditError extends Schema.TaggedError<
  ConfigEditError,
  { readonly brand: unique symbol }
>()("ConfigEditError", {
  message: Schema.String,
}) {
  get [CliError.userMessage]() {
    return this.message;
  }
}

export const fail = (message: string): never => {
  throw new ConfigEditError({ message });
};

export const deepEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const other = right as ReadonlyArray<unknown>;
    return (
      left.length === other.length && left.every((item, index) => deepEqual(item, other[index]))
    );
  }
  const leftKeys = Object.keys(left),
    rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      key =>
        Object.hasOwn(right, key) &&
        deepEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
};

/** Drop empty tables/objects, which removing a table's last entry may or may not leave behind. */
export const pruneEmpty = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(pruneEmpty);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value)
    .map(([key, item]) => [key, pruneEmpty(item)] as const)
    .filter(
      ([, item]) =>
        !(
          typeof item === "object" &&
          item !== null &&
          !Array.isArray(item) &&
          Object.keys(item).length === 0
        ),
    );
  return Object.fromEntries(entries);
};

/** The line ending a file already uses; LF for new or single-line files. */
export const lineEnding = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

type Segment = string | number;
type Container = Record<string, unknown> | Array<unknown>;
const isContainer = (value: unknown): value is Container =>
  typeof value === "object" && value !== null;

/** Expected document after an operation, used to verify the textual edit. */
export const setIn = (document: unknown, path: ReadonlyArray<Segment>, value: unknown): unknown => {
  const root = structuredClone(document) as Container;
  let node: Container = root;
  path.slice(0, -1).forEach(segment => {
    const current = (node as Record<Segment, unknown>)[segment];
    if (!isContainer(current)) (node as Record<Segment, unknown>)[segment] = {};
    node = (node as Record<Segment, unknown>)[segment] as Container;
  });
  (node as Record<Segment, unknown>)[path.at(-1)!] = structuredClone(value);
  return root;
};

export const deleteIn = (document: unknown, path: ReadonlyArray<Segment>): unknown => {
  const root = structuredClone(document) as Container;
  let node: unknown = root;
  for (const segment of path.slice(0, -1)) {
    if (!isContainer(node)) return root;
    node = (node as Record<Segment, unknown>)[segment];
  }
  if (isContainer(node) && !Array.isArray(node)) delete node[path.at(-1) as string];
  return root;
};

export const getIn = (document: unknown, path: ReadonlyArray<Segment>): unknown => {
  let node = document;
  for (const segment of path) {
    if (!isContainer(node) || !Object.hasOwn(node, segment)) return undefined;
    node = (node as Record<Segment, unknown>)[segment];
  }
  return node;
};
