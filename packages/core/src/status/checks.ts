import { Schema } from "effect";

// Pure health evaluation: native observations in, checks out. Every check that
// can need attention says what is wrong, how to fix it, and what to inspect.

const State = Schema.Literals(["ok", "attention", "unknown", "info"]);
type State = typeof State.Type;

export const Check = Schema.Struct({
  name: Schema.String,
  state: State,
  detail: Schema.String,
  /** A command that shows more detail. */
  action: Schema.String,
  /** Fix steps, one per line; may contain `code` spans. */
  fix: Schema.String,
});
export type Check = typeof Check.Type;

export const HostSnapshot = Schema.Struct({
  host: Schema.String,
  checkedAt: Schema.String,
  checks: Schema.Array(Check),
  versions: Schema.Record(Schema.String, Schema.String),
  disks: Schema.Array(
    Schema.Struct({ path: Schema.String, percent: Schema.Finite, freeGib: Schema.Finite }),
  ),
  recent: Schema.Array(Schema.Struct({ startedAt: Schema.String, status: Schema.String })),
});
export type HostSnapshot = typeof HostSnapshot.Type;

export const Report = Schema.Struct({
  checkedAt: Schema.String,
  hosts: Schema.Array(HostSnapshot),
});
export type Report = typeof Report.Type;

export const check = (
  name: string,
  state: State,
  detail: string,
  action = "",
  fix = "",
): Check => ({ name, state, detail, action, fix });

export const needsAttention = (item: Check) => item.state !== "ok" && item.state !== "info";
export const overall = (snapshot: HostSnapshot): "ok" | "attention" =>
  snapshot.checks.length > 0 && !snapshot.checks.some(needsAttention) ? "ok" : "attention";

const MAX_AGE_MINUTES = 45;

const present = (value: ReadonlyArray<unknown> | string | number | null | undefined): boolean =>
  Array.isArray(value) ? value.length > 0 : Boolean(value);

class FutureTimestamp extends Error {}

const ageSeconds = (value: string, now: Date) => {
  const age = (now.getTime() - Date.parse(value)) / 1000;
  if (Number.isNaN(age)) throw new FutureTimestamp("invalid timestamp");
  if (age < -300) throw new FutureTimestamp("future timestamp");
  return Math.max(0, age);
};

const Timestamp = Schema.String.check(
  Schema.makeFilter(value => Number.isFinite(Date.parse(value))),
);
export const ApplyRecord = Schema.Struct({
  started_at: Timestamp,
  status: Schema.NonEmptyString,
  exit_code: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  duration_ms: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});
type ApplyRecord = typeof ApplyRecord.Type;

export const applyCheck = (
  records: ReadonlyArray<ApplyRecord>,
  now: Date,
  task: string,
  maxAgeMinutes = MAX_AGE_MINUTES,
  mise = "mise -C ~",
): Check => {
  const action = `${mise} tasks history ${task}; ${mise} tasks log ${task}`;
  if (records.length === 0)
    return check(
      "Apply",
      "unknown",
      "No recorded apply yet",
      action,
      `Run \`${mise} ${task}\` once to record an apply.`,
    );
  const latest = records.reduce((a, b) =>
    Date.parse(a.started_at) >= Date.parse(b.started_at) ? a : b,
  );
  const age = ageSeconds(latest.started_at, now);
  if (latest.status !== "ok" || latest.exit_code !== 0) {
    return check(
      "Apply",
      "attention",
      `Last apply ${latest.status}; exit ${latest.exit_code ?? "none"}`,
      action,
      `Read the failing step with \`${mise} tasks log ${task}\`, fix it, then run \`${mise} ${task}\`.`,
    );
  }
  if (age / 60 > maxAgeMinutes) {
    return check(
      "Apply",
      "attention",
      `Last successful apply ${Math.floor(age / 60)}m ago (limit ${maxAgeMinutes}m)`,
      action,
      `Check what runs the apply task, then run \`${mise} ${task}\` once.`,
    );
  }
  return check(
    "Apply",
    "ok",
    `Applied ${Math.floor(age / 60)}m ago; ${((latest.duration_ms ?? 0) / 1000).toFixed(1)}s`,
  );
};

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalTimestamp = Schema.optionalKey(Schema.NullOr(Timestamp));
const optionalPaths = Schema.optionalKey(Schema.Array(Schema.String));
const DotHistory = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  tracked_entries: Schema.optionalKey(Schema.Int),
  unavailable: optionalText,
  watcher: optionalText,
  unsaved: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  sync: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        origin: optionalText,
        branch: optionalText,
        mode: optionalText,
        conflicts: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
        last_error: optionalText,
        application_failure: optionalText,
        validation_error: optionalText,
        last_fetch: optionalTimestamp,
        pending_applications: optionalPaths,
        declarations_changed: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  health: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        watcher: Schema.optionalKey(
          Schema.NullOr(
            Schema.Struct({
              consecutive_failures: Schema.optionalKey(
                Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
              ),
              degraded: optionalPaths,
              last_reconcile: optionalTimestamp,
            }),
          ),
        ),
      }),
    ),
  ),
});
type DotHistory = typeof DotHistory.Type;

const syncFixes = (mise: string): Record<string, string> => {
  const watcherFix = `Run \`${mise} dot status\` and restart the configured history watcher.`;
  return {
    "history unavailable": `Run \`${mise} dot status\` to inspect the local history error.`,
    "history watcher not running": watcherFix,
    "watcher degraded": watcherFix,
    "watcher heartbeat stale/missing": watcherFix,
    "unexpected sync origin/branch": `Use the configured branch and URL with \`${mise} dot origin set --branch BRANCH URL\`.`,
    "sync conflicts": `Inspect conflicts with \`${mise} dot status\` and choose a side for each path with \`${mise} dot pull --take-remote PATH\` or \`--keep-local PATH\`.`,
    "sync error": `Run \`${mise} dot status\`. Check network access and the Git credentials for the configured origin.`,
    "publication blocked by secret-safety scan; review locally":
      `Run \`${mise} dot sync\` to see the flagged file and line. Remove and rotate exposed secrets. ` +
      "For a false positive, add the exact value to `history.allow_secret_values` in your mise config.",
    "native apply failure": `Run \`${mise} dot pull\` to see which file failed to apply, fix it, then pull again.`,
    "invalid declarations": `Run \`${mise} dot status\` to see the error. Fix the TOML in the named file, or update mise if the key is newer than this host's version.`,
    "origin fetch stale/missing": `Run \`${mise} dot status\` and check how this host fetches from its Git origin.`,
    "tracked changes unverified": `Run \`${mise} dot status\` and check that mise can read the tracked files.`,
    "source changes pending": `Review pending changes with \`${mise} dot status\` and apply incoming changes with \`${mise} dot pull\`.`,
  };
};

const watcherIssues = (history: DotHistory, stale: (value?: string | null) => boolean) => {
  if (history.enabled === false || history.watcher === "not-declared") return [];
  if (history.watcher !== "running") return history.enabled ? ["history watcher not running"] : [];

  const watcher = history.health?.watcher;
  const issues: string[] = [];
  if (watcher?.consecutive_failures || watcher?.degraded?.length) issues.push("watcher degraded");
  if (stale(watcher?.last_reconcile)) issues.push("watcher heartbeat stale/missing");
  return issues;
};

export const syncCheck = (
  history: DotHistory,
  now: Date,
  origin?: { readonly url: string; readonly branch: string },
  maxAgeMinutes = MAX_AGE_MINUTES,
  mise = "mise -C ~",
): Check => {
  const sync = history.sync ?? {};
  const stale = (value?: string | null) => !value || ageSeconds(value, now) / 60 > maxAgeMinutes;
  const issues = watcherIssues(history, stale);
  if (history.unavailable) issues.push("history unavailable");
  if (origin && (sync.origin !== origin.url || sync.branch !== origin.branch))
    issues.push("unexpected sync origin/branch");
  for (const [key, label] of [
    ["conflicts", "sync conflicts"],
    ["last_error", "sync error"],
    ["application_failure", "native apply failure"],
    ["validation_error", "invalid declarations"],
  ] as const) {
    const value = sync[key];
    if (present(value))
      issues.push(
        key === "last_error" && String(value).includes("looks like a secret")
          ? "publication blocked by secret-safety scan; review locally"
          : label,
      );
  }
  if (sync.origin && sync.mode !== "manual" && stale(sync.last_fetch))
    issues.push("origin fetch stale/missing");
  if (history.enabled !== false && history.tracked_entries !== 0 && history.unsaved == null)
    issues.push("tracked changes unverified");
  if (present(history.unsaved) || present(sync.pending_applications))
    issues.push("source changes pending");
  const fixes = syncFixes(mise);
  const steps = [
    ...new Set(issues.map(issue => fixes[issue]).filter((fix): fix is string => !!fix)),
  ];
  return issues.length
    ? check("Sync", "attention", issues.join("; "), `${mise} dot status`, steps.join("\n"))
    : history.enabled === false
      ? check("Sync", "info", "Native history disabled")
      : check("Sync", "ok", "No history issues reported");
};

export const declarationsCheck = (history: DotHistory, mise = "mise -C ~"): Check => {
  const changed = history.sync?.declarations_changed;
  const action = `${mise} bootstrap --dry-run`;
  if (typeof changed !== "boolean")
    return check(
      "Declarations",
      "unknown",
      "Native declaration-review state unavailable",
      action,
      `Run \`${mise} dot status\` on this host to see why the state is missing.`,
    );
  return changed
    ? check(
        "Declarations",
        "info",
        "Configuration changed since full bootstrap; informational reminder, not detected drift",
        action,
        `Review with \`${action}\`.`,
      )
    : check("Declarations", "ok", "No native declaration-review marker");
};

const DotEntry = Schema.Struct({ state: Schema.NonEmptyString });
export const DotStatus = Schema.Struct({
  files: Schema.Array(DotEntry),
  edits: Schema.Array(DotEntry),
  orphaned: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
  history: DotHistory,
});
type DotStatus = typeof DotStatus.Type;

export const dotfilesCheck = (
  status: Pick<DotStatus, "files" | "edits" | "orphaned">,
  mise = "mise -C ~",
): Check => {
  const healthy = new Set(["applied", "tracked", "absent", "not_on_machine"]);
  const drift =
    [...status.files, ...status.edits].filter(item => !healthy.has(item.state)).length +
    (status.orphaned?.length ?? 0);
  return drift
    ? check(
        "Dotfiles",
        "attention",
        `${drift} entries need inspection`,
        `${mise} dot status`,
        `Run \`${mise} dot status\` to see each entry, then \`${mise} dot apply PATH\` to restore the declared version.`,
      )
    : check("Dotfiles", "ok", "Declared dotfiles match");
};

export const SelectedTools = Schema.Record(
  Schema.String,
  Schema.NonEmptyArray(Schema.Struct({ installed: Schema.Boolean })),
);
export const toolsCheck = (selected: typeof SelectedTools.Type, mise = "mise -C ~"): Check => {
  const tools = Object.values(selected);
  if (tools.length === 0)
    return check(
      "Tools",
      "unknown",
      "No selected tools reported",
      `${mise} ls --current`,
      `Run \`${mise} ls --current\` to inspect the selected tools.`,
    );
  const missing = tools.flat().filter(version => !version.installed).length;
  return missing
    ? check(
        "Tools",
        "attention",
        `${missing} requested installations missing`,
        `${mise} install`,
        `Run \`${mise} install\`.`,
      )
    : check("Tools", "ok", `${tools.length} selected tools installed`);
};

export const diskCheck = (
  label: string,
  percent: number,
  freeGib: number,
  threshold: number,
  mise = "mise -C ~",
): Check =>
  percent >= threshold
    ? check(
        label,
        "attention",
        `${percent}% allocated; ${freeGib} GiB free`,
        "df -h",
        `Use \`df -h\` to identify the full filesystem. To review unused mise installs, run \`${mise} prune --dry-run\`.`,
      )
    : check(label, "ok", `${percent}% allocated; ${freeGib} GiB free`);

export const launchdScheduleCheck = (output: string, label: string, mise = "mise -C ~"): Check => {
  const loaded = /^\s*type = LaunchAgent\s*$/m.test(output);
  const failure = /last exit code = (-?\d+)/.exec(output);
  const failed = failure !== null && Number(failure[1]) !== 0;
  return loaded && !failed
    ? check("LaunchAgent", "ok", "Apply LaunchAgent loaded")
    : check(
        "LaunchAgent",
        "attention",
        "Apply LaunchAgent needs inspection",
        `launchctl print gui/$(id -u)/${label}`,
        `Restart it with \`launchctl kickstart -k gui/$(id -u)/${label}\`. If it is not loaded, review \`${mise} bootstrap --dry-run\` and apply its services part.`,
      );
};

export const systemdScheduleCheck = (output: string, unit: string): Check => {
  const properties = Object.fromEntries(
    output
      .split("\n")
      .filter(line => line.includes("="))
      .map(line => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
  const active =
    properties.LoadState === "loaded" &&
    properties.ActiveState === "active" &&
    properties.UnitFileState === "enabled";
  return active
    ? check("Schedule", "ok", "Scheduled systemd timer enabled and active")
    : check(
        "Schedule",
        "attention",
        "Apply timer stopped, disabled or missing",
        `systemctl --user status ${unit}`,
        `Enable it with \`systemctl --user enable --now ${unit}\`.`,
      );
};

/** Parse `df -kP PATH` output into percent allocated and free GiB. */
export const parseDf = (output: string) => {
  const fields = output.trim().split("\n").at(-1)?.trim().split(/\s+/) ?? [];
  const total = Number(fields[1]);
  const available = Number(fields[3]);
  if (!(total > 0) || Number.isNaN(available)) throw new Error("unexpected df output");
  // Allocated = total - available, so APFS volumes report their shared container, not just their own usage.
  return {
    percent: Math.round((100 * (total - available)) / total),
    freeGib: Math.round(available / 2 ** 20),
  };
};
