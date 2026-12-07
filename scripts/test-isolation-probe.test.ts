// Run only by the regression test as a child `bun test` (which sets the flag): commits to a
// fixture repository created here. With an inherited GIT_DIR and no preload, the commit lands
// in the invoking repository instead, so ordinary test runs skip it.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.env.MACHINES_ISOLATION_PROBE !== "1")(
  "a fixture commits only to its own repository",
  () => {
    const directory = mkdtempSync(join(tmpdir(), "isolation-probe-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", directory, ...args], { stdio: "ignore" });
      git("init", "-q");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "probe",
      );
      expect(
        execFileSync("git", ["-C", directory, "rev-list", "--count", "HEAD"], {
          encoding: "utf8",
        }).trim(),
      ).toBe("1");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
