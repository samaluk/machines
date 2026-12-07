import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Package boundaries: core stands alone; modules and the CLI reach core only
// through its public entry (`@machines/core`), never by path.
const root = import.meta.dir;
const packages = [
  join(root, "packages/core"),
  join(root, "packages/cli"),
  ...readdirSync(join(root, "packages/modules")).map(name => join(root, "packages/modules", name)),
];
const sources = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? sources(join(directory, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(directory, entry.name)]
        : [],
  );
const specifiers = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
    match => match[1]!,
  );

test("each package imports other packages only through their public entry", () => {
  const violations: string[] = [];
  for (const pkg of packages) {
    for (const file of sources(join(pkg, "src"))) {
      for (const specifier of specifiers(file)) {
        const where = `${relative(root, file)} -> ${specifier}`;
        if (specifier.startsWith(".") && !resolve(dirname(file), specifier).startsWith(pkg + "/"))
          violations.push(where);
        if (/^@machines\/[^/]+\/./.test(specifier)) violations.push(where);
        if (pkg.endsWith("packages/core") && specifier.startsWith("@machines/"))
          violations.push(where);
      }
    }
  }
  expect(violations).toEqual([]);
});
