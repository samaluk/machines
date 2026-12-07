import { expect, test } from "bun:test";
import { Effect } from "effect";
import { htmlBlockMarkers, miseBlockMarkers, readBlock, writeBlock } from "./block.js";

const mise = miseBlockMarkers("machines-cli-auth");
const write = (text: string | null, body: string, markers = mise) =>
  Effect.runSync(writeBlock(text, markers, body));

test("creates, appends and replaces only the managed body", () => {
  const created = write(null, "line one\nline two\n");
  expect(created).toBe(`${mise.begin}\nline one\nline two\n${mise.end}\n`);
  // mise appends a new block directly after existing content.
  const appended = write("# Title\n\nUser text.", "body\n");
  expect(appended).toBe(`# Title\n\nUser text.\n${mise.begin}\nbody\n${mise.end}\n`);
  const surrounded = `Before\n${mise.begin}\nold\n${mise.end}\nAfter\n`;
  expect(write(surrounded, "new\nlines")).toBe(
    `Before\n${mise.begin}\nnew\nlines\n${mise.end}\nAfter\n`,
  );
  expect(write(surrounded, "old\n")).toBe(surrounded);
  expect(Effect.runSync(readBlock(surrounded, mise))).toBe("old\n");
  expect(Effect.runSync(readBlock("plain", mise))).toBeNull();
});

test("takes over a block whose begin line text changed and preserves CRLF", () => {
  const legacy = `${mise.beginPrefix} older wording\r\nold\r\n${mise.end}\r\n`;
  expect(write(legacy, "new\n")).toBe(`${mise.begin}\r\nnew\r\n${mise.end}\r\n`);
  const html = htmlBlockMarkers("x");
  expect(write("A\n", "b\n", html)).toBe("A\n<!-- BEGIN x -->\nb\n<!-- END x -->\n");
});

test("refuses repeated or incomplete markers", () => {
  for (const text of [
    `${mise.begin}\nbody\n`,
    `${mise.end}\n${mise.begin}\n`,
    `${mise.begin}\n${mise.end}\n${mise.begin}\n${mise.end}\n`,
  ]) {
    expect(Effect.runSync(Effect.flip(writeBlock(text, mise, "x"))).message).toMatch(
      /incomplete or repeated/,
    );
  }
});
