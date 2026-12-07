import { expect, test } from "bun:test";
import { Effect } from "effect";
import { editToml, type TomlOperation } from "./toml.js";

const edit = (text: string, ...operations: TomlOperation[]) =>
  Effect.runSync(editToml(text, operations));
const failure = (text: string, ...operations: TomlOperation[]) =>
  Effect.runSync(Effect.flip(editToml(text, operations))).message;
const set = (
  path: string,
  value: TomlOperation & { op: "set" } extends { value: infer V } ? V : never,
): TomlOperation => ({ op: "set", path: path.split("."), value });
const remove = (...path: string[]): TomlOperation => ({ op: "delete", path });

const fixture = `# Local comment
model = "personal/old" # chosen locally
model_reasoning_effort = 'medium'

[agents]
max_depth = 3 # CPA owns this

[model_providers.local]
experimental_bearer_token = "fixture-only"
headers = { "X-Fixture" = "1", nested = { a = [1, 2] } }

[[profiles.list]]
name = "first"

[projects."/local/project"]
trust_level = "trusted"
notes = """
multi-line with [brackets] and key = "value"
"""
`;

test("replaces values in place and keeps comments, quoting style and unrelated tables", () => {
  const result = edit(
    fixture,
    set("model", "personal/new"),
    set("agents.max_depth", 3),
    set("model_reasoning_effort", "high"),
  );
  expect(result).toBe(
    fixture
      .replace('"personal/old" # chosen locally', '"personal/new" # chosen locally')
      .replace("'medium'", '"high"'),
  );
});

test("unchanged values leave the text byte-identical", () => {
  expect(
    edit(
      fixture,
      set("model", "personal/old"),
      set("agents.max_depth", 3),
      remove("absent", "table"),
    ),
  ).toBe(fixture);
});

test("appends new keys after the last assignment of their table", () => {
  const result = edit(
    fixture,
    set("agents.default_subagent_model", "personal/child"),
    set("web_search", "disabled"),
  );
  expect(result).toBe(
    fixture
      .replace(
        "model_reasoning_effort = 'medium'\n",
        "model_reasoning_effort = 'medium'\nweb_search = \"disabled\"\n",
      )
      .replace(
        "max_depth = 3 # CPA owns this\n",
        'max_depth = 3 # CPA owns this\ndefault_subagent_model = "personal/child"\n',
      ),
  );
});

test("creates a missing table next to its relatives, before subtables, or at the end", () => {
  const servers = 'model = "m"\n\n[mcp_servers.node]\ncommand = "n"\n\n[features]\napps = false\n';
  expect(edit(servers, set("mcp_servers.executor-work.url", "https://e/mcp"))).toBe(
    'model = "m"\n\n[mcp_servers.node]\ncommand = "n"\n\n[mcp_servers.executor-work]\nurl = "https://e/mcp"\n\n[features]\napps = false\n',
  );
  expect(edit('model = "m"\n[agents.sub]\nk = 1\n', set("agents.default", "x"))).toBe(
    'model = "m"\n[agents]\ndefault = "x"\n\n[agents.sub]\nk = 1\n',
  );
  expect(edit('model = "m"\n', set("agents.a", "x"), set("agents.b", "low"))).toBe(
    'model = "m"\n\n[agents]\na = "x"\nb = "low"\n',
  );
  expect(edit("", set("features.apps", false))).toBe("[features]\napps = false\n");
  expect(edit('model = "m"', set("features.apps", false))).toBe(
    'model = "m"\n\n[features]\napps = false\n',
  );
});

test("root keys go after the last root assignment, or at the top of a table-only file", () => {
  expect(edit("[features]\na = true\n", set("model", "m"))).toBe(
    'model = "m"\n\n[features]\na = true\n',
  );
  expect(edit("# header comment\n[features]\na = true\n", set("model", "m"))).toBe(
    'model = "m"\n# header comment\n[features]\na = true\n',
  );
  expect(edit("", set("model", "m"))).toBe('model = "m"\n');
});

test("preserves CRLF line endings", () => {
  const crlf = 'model = "old"\r\n\r\n[agents]\r\nmax_depth = 2\r\n';
  expect(
    edit(crlf, set("model", "new"), set("agents.default", "x"), set("features.apps", false)),
  ).toBe(
    'model = "new"\r\n\r\n[agents]\r\nmax_depth = 2\r\ndefault = "x"\r\n\r\n[features]\r\napps = false\r\n',
  );
});

test("adds dotted keys beside existing dotted definitions", () => {
  expect(edit('agents.max_depth = 3\nmodel = "old"\n', set("agents.default", "x"))).toBe(
    'agents.max_depth = 3\nagents.default = "x"\nmodel = "old"\n',
  );
  expect(edit('[mcp_servers]\nnode.command = "n"\n', set("mcp_servers.node.url", "u"))).toBe(
    '[mcp_servers]\nnode.command = "n"\nnode.url = "u"\n',
  );
});

test("quotes keys that are not bare and escapes strings", () => {
  expect(
    edit("", set("model", 'a "quoted" \\ value\n'), {
      op: "set",
      path: ["projects", "/x y"],
      value: [1, "two"],
    }),
  ).toBe('model = "a \\"quoted\\" \\\\ value\\n"\n\n[projects]\n"/x y" = [1, "two"]\n');
});

test("removes owned tables and assignments in any layout and keeps neighbouring comments", () => {
  const servers =
    'model = "m"\n\n[mcp_servers.executor-personal]\nurl = "p"\nenabled = true\n\n[mcp_servers.executor-personal.env]\nA = "1"\n\n# describes node\n[mcp_servers.node]\ncommand = "n"\n';
  expect(edit(servers, remove("mcp_servers", "executor-personal"))).toBe(
    'model = "m"\n\n# describes node\n[mcp_servers.node]\ncommand = "n"\n',
  );
  expect(edit('model = "m"\n\n[mcp_servers.a]\nurl = "x"\n', remove("mcp_servers", "a"))).toBe(
    'model = "m"\n',
  );
  expect(
    edit(
      '[mcp_servers]\na = { url = "x" }\nb.url = "y"\nc = 1\n',
      remove("mcp_servers", "a"),
      remove("mcp_servers", "b"),
    ),
  ).toBe("[mcp_servers]\nc = 1\n");
  expect(edit('model = "m"\nweb_search = "live"\n', remove("web_search"))).toBe('model = "m"\n');
});

test("fails closed on layouts it does not own", () => {
  expect(failure("agents = { max_depth = 3 }\n", set("agents.default", "x"))).toMatch(
    /defined inline/,
  );
  expect(failure("agents = { max_depth = 3 }\n", set("agents.max_depth", 4))).toMatch(
    /defined inline/,
  );
  expect(failure("[[agents]]\nmax_depth = 3\n", set("agents.max_depth", 4))).toMatch(
    /array of tables/,
  );
  expect(
    failure(
      '[mcp_servers]\na = { url = "x", env = { k = 1 } }\n',
      remove("mcp_servers", "a", "env"),
    ),
  ).toMatch(/inline table/);
  expect(failure("not toml = = 1\n", set("model", "x"))).toMatch(/could not be parsed/);
  expect(failure('model = "x"\n', set("model.inner", "x"))).toMatch(/defined inline/);
});
