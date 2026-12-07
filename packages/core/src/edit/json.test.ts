import { expect, test } from "bun:test";
import { Effect } from "effect";
import { editJson, type JsonOperation } from "./json.js";

const edit = (text: string, ...operations: JsonOperation[]) =>
  Effect.runSync(editJson(text, operations));
const failure = (text: string, ...operations: JsonOperation[]) =>
  Effect.runSync(Effect.flip(editJson(text, operations))).message;
const canonical = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

test("matches a full two-space re-serialization on canonical documents", () => {
  const before = {
    provider: { existing: true },
    mcpServers: { unrelated: { command: "x", args: ["a"] } },
    other: 42,
    emoji: "café ✓",
  };
  const after = structuredClone(before) as Record<string, any>;
  after.mcpServers["executor-work"] = { url: "https://e/mcp?connection=w", type: "http" };
  after.mcpServers.unrelated.command = "y";
  after.added = { nested: { deep: [1, 2] } };
  expect(
    edit(
      canonical(before),
      {
        op: "set",
        path: ["mcpServers", "executor-work"],
        value: { url: "https://e/mcp?connection=w", type: "http" },
      },
      { op: "set", path: ["mcpServers", "unrelated", "command"], value: "y" },
      { op: "set", path: ["added", "nested", "deep"], value: [1, 2] },
    ),
  ).toBe(canonical(after));
  delete after.mcpServers.unrelated;
  delete after.added;
  expect(edit(canonical(after), { op: "delete", path: ["absent"] })).toBe(canonical(after));
});

test("creates members inside empty objects and documents", () => {
  expect(
    edit("{}\n", { op: "set", path: ["mcpServers", "executor-work", "url"], value: "u" }),
  ).toBe(canonical({ mcpServers: { "executor-work": { url: "u" } } }));
  expect(
    edit('{\n  "mcpServers": {}\n}\n', {
      op: "set",
      path: ["mcpServers", "a"],
      value: { url: "u" },
    }),
  ).toBe(canonical({ mcpServers: { a: { url: "u" } } }));
});

test("edits array members in place and keeps other formatting", () => {
  const text =
    '{\n    "models": [\n        {"slug": "a", "context_window": 800000, "base_instructions": "keep\\nme"},\n        {"slug": "b"}\n    ]\n}';
  expect(
    edit(
      text,
      { op: "set", path: ["models", 0, "context_window"], value: 500000 },
      { op: "set", path: ["models", 1, "context_window"], value: 1 },
    ),
  ).toBe(
    '{\n    "models": [\n        {"slug": "a", "context_window": 500000, "base_instructions": "keep\\nme"},\n        {"slug": "b", "context_window": 1}\n    ]\n}',
  );
});

test("keeps compact documents compact and preserves CRLF", () => {
  expect(
    edit(
      '{"a":1,"b":{"c":2}}',
      { op: "set", path: ["b", "d"], value: [1] },
      { op: "delete", path: ["a"] },
    ),
  ).toBe('{"b":{"c":2,"d":[1]}}');
  expect(edit('{\r\n  "a": 1\r\n}\r\n', { op: "set", path: ["b"], value: { c: true } })).toBe(
    '{\r\n  "a": 1,\r\n  "b": {\r\n    "c": true\r\n  }\r\n}\r\n',
  );
});

test("removes members with only their own comma", () => {
  const text = canonical({ servers: { a: 1, b: { url: "x" }, c: 3 } });
  expect(edit(text, { op: "delete", path: ["servers", "a"] })).toBe(
    canonical({ servers: { b: { url: "x" }, c: 3 } }),
  );
  expect(edit(text, { op: "delete", path: ["servers", "b"] })).toBe(
    canonical({ servers: { a: 1, c: 3 } }),
  );
  expect(edit(text, { op: "delete", path: ["servers", "c"] })).toBe(
    canonical({ servers: { a: 1, b: { url: "x" } } }),
  );
  expect(edit(canonical({ servers: { a: 1 } }), { op: "delete", path: ["servers", "a"] })).toBe(
    canonical({ servers: {} }),
  );
});

test("fails closed on invalid documents, duplicate keys and wrong shapes", () => {
  expect(failure('{"a": 1,}', { op: "set", path: ["a"], value: 2 })).toMatch(/could not be parsed/);
  expect(failure('{"a": 1, "a": 2}', { op: "set", path: ["a"], value: 3 })).toMatch(
    /Duplicate JSON key/,
  );
  expect(failure('{"a": [1]}', { op: "set", path: ["a", "b"], value: 3 })).toMatch(
    /not a JSON object/,
  );
  expect(failure("[]", { op: "set", path: ["a"], value: 3 })).toMatch(/not a JSON object/);
});
