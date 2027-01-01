"""What Machines promises its users, as scenarios. Each uses only synthetic homes and stubs."""

import datetime
import fcntl
import json
import os
import signal
import subprocess
import time

from harness import PLATFORM, dump

SCENARIOS = {}


def scenario(function):
    SCENARIOS[function.__name__] = function
    return function


def ago(minutes):
    moment = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=minutes)
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


# --- Command line ---


@scenario
def help_for_every_command(c):
    c.run()
    c.run("--help")
    c.run("-h")
    c.run("--version")
    c.run("-v")
    for path in (
        "bootstrap", "bootstrap describe", "bootstrap preview", "bootstrap apply", "bootstrap status",
        "bootstrap plan", "codex-features", "codex-features preview", "project-inventory", "project-plan",
        "skill-layout", "status", "plan", "apply", "run",
    ):
        c.run(*path.split(), "--help")
    c.run("plan", "nope", "--help")
    c.run("nope", "--help")
    c.run("--help", "plan")
    c.run("plan", "--version")
    c.run("-hv")


@scenario
def usage_errors(c):
    for line in (
        "nope|pln|statuss|project-pln|plan --nope|plan --jsn|plan extra|plan a b|plan --json=maybe|plan --json=TRUE"
        "|plan --json=true|plan --json true|plan --json no|plan --json TRUE|plan --no-json|plan --no-check=1"
        "|plan --no-check true|plan --json --json|plan --module|plan --module --json|plan --module x --module y"
        "|plan --module=x|plan --module=|plan -j|plan -x5|plan -3|plan -- --json|-- plan|--nope plan|plan --nope --bad x"
        "|apply|apply --yes|apply --yes --plan /nope|apply --plan|apply --plan=a --plan=b --yes|run|run a|run - -|run a b"
        "|run a b c|run a b --target|run --nope x|bootstrap|bootstrap nope|bootstrap descrbe --directory /x"
        "|bootstrap describe|bootstrap describe --directory /tmp|bootstrap --directory /tmp describe --only a,b"
        "|bootstrap describe --directory /tmp --all|bootstrap describe --directory /tmp --all --only a"
        "|bootstrap describe --directory /tmp --all --all|bootstrap describe --directory /nope --all"
        "|bootstrap describe --directory /etc/hosts --all|bootstrap describe --directory=/tmp --only A"
        "|bootstrap describe --directory /tmp --only a,a|bootstrap describe --directory /tmp --only a,"
        "|bootstrap describe --directory /tmp --scope x|bootstrap status --all|bootstrap --scope x describe"
        "|bootstrap --directory|bootstrap --directory= describe --all|codex-features|codex-features preview"
        "|codex-features preview --policy p --executable e|codex-features preview --policy p --executable e --home h"
        "|codex-features preview --policy /p --executable /e --home /h|project-inventory|project-plan --checkout /tmp"
        "|project-plan --checkout /tmp --config x|project-plan extra|skill-layout|skill-layout x|status|status --notify"
        "|--|-- --help|bootstrap --"
    ).split("|"):
        c.run(*line.split())
    c.run("")


# --- Configuration ---

DEMO = """[bootstrap]
directory = "."
defaultScope = "demo"

[bootstrap.scopes]
demo = "dotfiles"
work = "tools,dotfiles"
"""


@scenario
def bootstrap_scopes(c):
    c.config(DEMO)
    c.stub("mise", 'case "$*" in *dry-run*) echo preview;; *) echo "warn" >&2; exit 7;; esac')
    c.run("bootstrap", "--help")
    c.run("bootstrap", "describe")
    c.run("bootstrap", "describe", "--scope", "work")
    c.run("bootstrap", "describe", "--directory", "/tmp")
    c.run("bootstrap", "preview")
    c.run("bootstrap", "preview", "--only", "tools")
    c.run("bootstrap", "preview", "--all")
    c.run("bootstrap", "apply")
    c.run("bootstrap", "apply", "--yes")
    c.run("bootstrap", "status", "--json")
    c.run("bootstrap", "plan")


@scenario
def bootstrap_executable(c):
    c.config('[bootstrap]\ndirectory = "~/setup"\nexecutable = "~/missing/mise"\n')
    c.run("bootstrap", "describe", "--all")
    c.mkdir("setup")
    c.run("bootstrap", "describe", "--all")
    c.run("bootstrap", "preview", "--all")


@scenario
def config_discovery(c):
    c.write("machines.config.ts", 'throw new Error("should not run");')
    c.config(DEMO.replace("dotfiles", "parent"))
    child = c.home / "child"
    c.write("child/machines.config.ts", 'export default { bootstrap: { directory: "~", scopes: { r: "child" }, defaultScope: "r" } };')
    c.run("bootstrap", "describe", cwd=child)
    c.run("bootstrap", "describe", cwd=child, env={"MACHINES_CONFIG": "../machines.config.toml"})
    c.run("bootstrap", "describe", cwd=child, env={"MACHINES_CONFIG": "~/x.toml"})
    c.run("--help", env={"HOME": None})


@scenario
def config_script_data(c):
    c.write("base.toml", DEMO)
    c.write("machines.config.ts", 'import type { MachinesConfig } from "./types-that-do-not-exist.ts";\nimport base from "./base.toml";\n\nexport default base;\n')
    c.run("bootstrap", "describe")
    c.write(
        "machines.config.ts",
        'import type { MachinesConfig } from "./nope.ts";\n\n// Comment { with braces }\nexport default {\n'
        "  /* block */ bootstrap: { directory: '.', scopes: { \"routine\": `dotfiles,tools`, }, defaultScope: \"routine\" },\n"
        '  homes: { "studio/codex": { harness: "codex", path: "~/codex", scope: "studio" } },\n'
        "  modules: { t3: {}, },\n} satisfies MachinesConfig;\n",
    )
    c.run("bootstrap", "describe")
    c.run("skill-layout")
    c.write("machines.config.ts", 'const directory = ".";\nexport default { bootstrap: { directory, scopes: { a: "tools" }, defaultScope: "a" } };\n')
    c.run("bootstrap", "describe")


@scenario
def config_refusals(c):
    for text in (
        "[bootstrap\n",
        "[bootstrap]\ndirectory = secret-value\n",
        "a = 1\na = 2\n",
    ):
        c.config(text)
        c.run("--help")
    c.path("machines.config.toml").unlink()
    c.path("machines.config.toml").symlink_to("missing.toml")
    c.run("--help")
    c.path("machines.config.toml").unlink()
    c.run("--help", env={"MACHINES_CONFIG": "missing.toml"})
    c.config("[modules.nope]\n")
    c.run("plan")
    for home in ('path = "relative"', 'path = "/"', f'path = "{c.home}/a/"'):
        c.config(f'[homes.one]\nharness = "codex"\nscope = "a"\n{home}\n\n[homes.two]\nharness = "codex"\nscope = "a"\npath = "~/a"\n')
        c.run("plan")


@scenario
def config_shape_errors(c):
    """Invalid shapes exit 2 naming the file or module; the detail below that is not a contract."""
    for text in (
        "[bootstrap]\ndirectory = 12\n",
        '[bootstrap]\nparts = "dotfiles"\n',
        "extra = true\n",
        '[homes."bad id"]\nharness = "codex"\npath = "~/a"\nscope = "a"\n',
        '[homes.a]\nharness = "Codex"\npath = "~/a"\nscope = "a"\n',
        '[homes.a]\nharness = "codex"\npath = "~/a"\nscope = "a"\nrole = "x"\n',
        "[modules.skill-home]\n",
        "[modules.skill-home]\ncommand = []\n",
        "[modules.t3]\nport = 1\n",
        '[status]\napplyTask = "a"\napplyMaxAgeMinutes = 0\nhosts = []\n',
        '[status]\nhosts = []\n',
        "[modules.cli-guidance]\nblocks = []\n",
        '[modules.claude]\nhomes = ["a"]\n[modules.claude.scopes.a]\nmodel = "a/b"\neffort = "huge"\nauto_compact = true\n',
        '[modules.codex.scopes.a.config]\nmodel = "a/b"\nmodel_auto_compact_token_limit = -1\n',
        '[modules.executor]\norigin = "https://e.test"\nconnections = { a = "NOT-A-UUID" }\naccess = {}\n',
        '[modules.cliproxyapi-discovery]\nopencode = [{ home = "a", package = "b@latest", providerId = "c" }]\n',
        '[modules.opencode-service]\nservices = [{ home = "a", label = "b", launcher = "c", stateHome = "d", port = 80 }]\n',
        '[modules.hex]\nexecutable = "/a"\nlabel = "b"\nmodel = "nomodel"\nservice = { stateHome = "/s", port = 4000 }\n',
        '[homes."ä"]\nharness = "codex"\npath = "~/a"\nscope = "a"\n',
        '[homes.a]\nharness = "cödex"\npath = "~/a"\nscope = "a"\n',
        '[homes.a]\nharness = "codex"\npath = "~/a"\nscope = "aé"\n',
        '[modules."é"]\n',
    ):
        c.config(text)
        step = c.run("--help")
        step["stderr"] = step["stderr"].split("\n")[0]


@scenario
def skill_layouts(c):
    names = ["codex", "claude", "opencode", "pi", "fx", "cursor", "grok", "antigravity", "other"]
    c.config("\n".join(f'[homes."{name}"]\nharness = "{name}"\npath = "~/h/{name}/"\nscope = "a"\n' for name in names))
    c.run("skill-layout")


# --- Plan and apply ---

GUIDANCE = """
[homes."studio/codex"]
harness = "codex"
path = "~/codex"
scope = "studio"

[homes."studio/claude"]
harness = "claude"
path = "~/claude"
scope = "studio"

[homes."lab/pi"]
harness = "pi"
path = "~/pi"
scope = "lab"

[homes."lab/opencode"]
harness = "opencode"
path = "~/opencode"
scope = "lab"

[modules.cli-guidance]
blocks = [
  { id = "auth", source = "~/body.md" },
  { id = "extra", source = "~/extra.md", homes = ["*/claude", "lab/*"], markers = "html" },
]
"""


@scenario
def guidance_plan_and_apply(c):
    c.config(GUIDANCE)
    c.run("plan")
    c.write("body.md", "private body\nline two")
    c.write("extra.md", "extra\r\nbody\r\n")
    c.write("codex/AGENTS.md", "normal\n")
    c.write("codex/AGENTS.override.md", "override", 0o644)
    c.write("claude/CLAUDE.md", "Before\r\n# >>> mise:auth >>> older words\r\nold\r\n# <<< mise:auth <<<\r\nAfter\r\n", 0o640)
    c.write("pi/AGENTS.override.md", "")
    c.run("plan")
    c.run("plan", "--check")
    review = c.run("plan", "--json")["stdout"]
    c.write("plan.json", review)
    c.run("apply")
    c.run("apply", "--yes", "--plan", "plan.json")
    c.run("plan", "--check", "--json")
    c.run("apply", "--yes")
    c.write("body.md", "changed\n")
    c.run("apply", "--yes", "--plan", "plan.json")
    c.write("plan.json", "{}")
    c.run("apply", "--yes", "--plan", "plan.json")
    c.run("plan", "--module", "cli-guidance", "--module", "nope")
    c.run("plan", "--module", "cli-guidance")


@scenario
def guidance_refusals(c):
    c.config(GUIDANCE)
    c.write("extra.md", "x\n")
    c.write("body.md", "x\n")
    c.write("codex/AGENTS.md", "# >>> mise:auth >>> a\nno end\n")
    c.run("plan")
    c.write("codex/AGENTS.md", b"\xff\xfe")
    c.run("plan")
    c.path("codex/AGENTS.md").unlink()
    c.path("codex/AGENTS.md").symlink_to("../body.md")
    c.run("plan")
    c.path("codex/AGENTS.md").unlink()
    c.mkdir("codex/AGENTS.md")
    c.run("plan")
    c.config(GUIDANCE.replace('"*/claude"', '"nope/*"'))
    c.run("plan")


@scenario
def apply_failures_keep_files(c):
    c.config(GUIDANCE)
    c.write("extra.md", "x\n")
    c.write("body.md", "x\n")
    c.write("codex/AGENTS.md", "keep\n")
    c.path("codex").chmod(0o500)
    c.run("apply", "--yes")
    c.path("codex").chmod(0o700)
    c.run("apply", "--yes")


@scenario
def apply_waits_for_the_lock(c):
    c.config(GUIDANCE)
    c.write("extra.md", "x\n")
    c.write("body.md", "x\n")
    c.mkdir("codex")
    lock = c.write(".local/state/machines/apply.lock", "")
    with open(lock) as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        c.run("apply", "--yes")
    c.run("apply", "--yes")


@scenario
def interrupts(c):
    c.config('[modules.cpa]\ncommand = ["~/slow"]\n')
    c.write("slow", '#!/bin/sh\n(sleep 4; touch "$HOME/survivor") &\nwait\n', 0o755)
    group = c.root / "group"
    c.stub("sleep", f'ps -o pgid= -p $$ > "{group}"; exec /bin/sleep "$@"', log=False)
    with open(c.write(".local/state/machines/apply.lock", "")) as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        c.interrupt("apply", "--yes", after=0.3)
        c.interrupt("run", "cpa", "plan", "--yes", number=signal.SIGTERM, after=5,
                    ready=lambda: group.exists() and group.stat().st_size > 0)
    pgid = int(group.read_text())
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            break
        time.sleep(0.02)
    c.run("--version")


CLAUDE = """
[homes."studio/claude"]
harness = "claude"
path = "~/studio"
scope = "studio"

[homes."lab/claude"]
harness = "claude"
path = "~/lab"
scope = "lab"

[homes."default/claude"]
harness = "claude"
path = "~/.claude"
scope = "studio"
role = "default"

[modules.claude]
homes = ["studio/claude", "lab/claude"]
cpa = { root = "~/cpa/" }

[modules.claude.scopes.studio]
model = "studio/vendor/nova"
effort = "high"
auto_compact = false

[modules.claude.scopes.lab]
model = "lab/atlas"
effort = "low"
auto_compact = true
"""


@scenario
def claude_defaults(c):
    c.config(CLAUDE)
    c.run("plan")
    c.write("studio/settings.json", '{"model":"old","hooks":{"a":[1,2]}}', 0o644)
    c.write("lab/settings.json", '{\n\t"env": {\n\t\t"X": "é"\n\t}\n}')
    c.write("cpa/gateway.json", "{}")
    c.run("plan", "--json")
    c.run("apply", "--yes")
    c.run("plan")
    c.write("lab/settings.json", '{"model": 1, "model": 2}')
    c.run("plan")
    c.write("lab/settings.json", "{bad")
    c.run("plan")
    for old, new in (
        ('homes = ["studio/claude"', 'homes = ["default/claude"'),
        ('homes = ["studio/claude"', 'homes = ["*/claude"'),
        ('"studio/vendor/nova"', '"lab/x"'),
        ('"studio/vendor/nova"', '"studio/../x"'),
        ('"studio/vendor/nova"', '"studio/a b"'),
        ("[modules.claude.scopes.lab]", "[modules.claude.scopes.other]"),
    ):
        c.config(CLAUDE.replace(old, new))
        c.run("plan")


IDS = {
    "studio": "11111111-1111-4111-8111-111111111111",
    "lab": "22222222-2222-4222-8222-222222222222",
    "archive": "33333333-3333-4333-8333-333333333333",
}
ORIGIN = "https://executor.example.test:8444"


def executor_url(context, mode=None):
    return f"{ORIGIN}/mcp?connection={IDS[context]}" + (f"&elicitation_mode={mode}" if mode else "")


def executor_config(extra="", homes=None, access='studio = ["studio", "lab", "archive"]\nlab = ["lab"]', origin=ORIGIN):
    if homes is None:
        homes = [
            (scope, name, f"~/{scope}/{name}")
            for scope in ("studio", "lab")
            for name in ("codex", "claude", "pi", "opencode", "fx", "cursor", "grok", "antigravity")
        ]
    text = "".join(f'[homes."{scope}/{name}"]\nharness = "{name}"\npath = "{path}"\nscope = "{scope}"\n\n' for scope, name, path in homes)
    connections = "".join(f'{key} = "{value}"\n' for key, value in IDS.items())
    return f'{text}[modules.executor]\norigin = "{origin}"\n{extra}\n[modules.executor.connections]\n{connections}\n[modules.executor.access]\n{access}\n'


def executor_files(c):
    c.write(
        "studio/codex/config.toml",
        '# Codex profile\nmodel = "studio/x"\n\n[model_providers.gw]\nbase_url = "http://127.0.0.1:1/v1"\nexperimental_bearer_token = "fixture-only"\n\n'
        f'[mcp_servers.node_repl]\ncommand = "node"\n\n[mcp_servers.executor-lab]\nurl = "{executor_url("lab")}"\nstartup_timeout_sec = 30\n\n[projects."/local/project"]\ntrust_level = "trusted"\n',
    )
    c.write("studio/claude/.claude.json", {"first": "2026-01-01", "mcpServers": {"unrelated": {"command": "existing"}}, "other": [1, {"a": "é"}]}, 0o644)
    c.write("studio/opencode/opencode.json", {"$schema": "https://opencode.ai/config.json", "mcp": {"servers": {}}, "model": "x"})
    c.write("studio/fx/.fx/mcp.json", {"mcpServers": {"executor-studio": {"url": executor_url("studio", "browser"), "type": "http"}}})
    c.write("lab/codex/config.toml", f'model = "lab/x"\n\n[mcp_servers.executor-studio]\nurl = "{executor_url("studio", "browser")}"\n\n[features]\napps = false\n')
    c.write(
        "lab/claude/.claude.json",
        {"mcpServers": {"executor-studio": {"type": "http", "url": executor_url("studio", "browser")}, "executor-lab": {"type": "http", "url": executor_url("lab", "automatic")}, "local": {"command": "x"}}},
    )
    c.write("lab/pi/mcp.json", "")
    c.write("lab/opencode/opencode.json", {"mcp": {"servers": {"executor-archive": {"url": executor_url("archive", "browser"), "type": "remote", "enabled": False}}}})
    for name in ("studio/pi", "lab/fx/.fx", "studio/cursor", "lab/cursor", "studio/grok", "lab/grok", "studio/antigravity", "lab/antigravity"):
        c.mkdir(name)


@scenario
def executor_projection(c):
    c.config(executor_config())
    c.run("plan")
    executor_files(c)
    c.run("plan", "--json")
    c.run("apply", "--yes")
    c.run("plan", "--check")
    for mode in ("browser", "automatic"):
        c.config(executor_config(f'elicitation = "{mode}"'))
        c.run("plan")
        c.run("apply", "--yes")
        c.run("plan", "--check")


@scenario
def executor_optional_homes(c):
    executor_files(c)
    c.config(executor_config('optional = ["lab/*", "studio/codex"]\nhomes = ["*/codex", "*/pi"]'))
    c.path("studio/codex/config.toml").unlink()
    c.path("lab/pi/mcp.json").unlink()
    c.path("lab/pi").rmdir()
    c.run("plan")
    c.config(executor_config('homes = ["*/codex", "*/pi"]'))
    c.run("plan")
    c.config(executor_config('homes = ["studio/pi", "lab/pi"]'))
    c.run("plan")


@scenario
def executor_bridge(c):
    executor_files(c)
    c.write(
        "lab/antigravity/mcp_config.json",
        {"mcpServers": {"executor-lab": {"url": executor_url("lab"), "timeoutSeconds": 60}, "executor-studio": {"url": executor_url("studio")}, "unrelated": {"command": "/usr/bin/other"}}},
    )
    bridge = 'homes = ["*/antigravity", "*/cursor"]\nmcpRemote = { executable = "~/bin/mcp-remote", homes = ["lab/*"%s] }'
    c.config(executor_config(bridge.replace('"lab/*"%s', '"lab/antigravity", "studio/cursor"')))
    c.run("plan")
    c.run("apply", "--yes")
    c.run("plan", "--check")
    c.config(executor_config(bridge.replace('"lab/*"%s', '"lab/antigravity"').replace("~/bin", "~/new")))
    c.run("apply", "--yes")
    c.config(executor_config('homes = ["*/antigravity", "*/cursor"]'))
    c.run("apply", "--yes")
    c.run("plan", "--check")
    c.config(executor_config('homes = ["studio/antigravity"]\nmcpRemote = { executable = "/r", homes = ["studio/antigravity"], connections = ["lab"] }'))
    c.run("apply", "--yes")
    c.run("plan", "--check")


@scenario
def executor_refusals(c):
    one = [("lab", "claude", "~/lab")]
    ok = executor_url("lab")
    servers = [
        {"executor-lab": {"url": "https://elsewhere.test/mcp"}},
        {"executor-lab": {"url": f"{ORIGIN}/other?connection={IDS['lab']}"}},
        {"executor-lab": {"url": executor_url("studio")}},
        {"executor-lab": {"url": ok + "&x=1"}},
        {"executor-lab": {"url": ok + f"&connection={IDS['lab']}"}},
        {"executor-lab": {"url": ok + "#f"}},
        {"executor-lab": {"url": ok.replace("https://", "https://user@")}},
        {"executor-lab": {"url": ok, "headers": {"Authorization": "x"}}},
        {"executor-lab": {"url": ok, "headers": {}}},
        {"executor-lab": {"url": ok, "command": "x"}},
        {"executor-lab": {"url": ok, "command": ""}},
        {"executor-lab": {"command": "x"}},
        {"executor-lab": "x"},
        {"mine": {"url": f"{ORIGIN}/mcp/"}},
        {"mine": {"url": f"https://EXECUTOR.example.test:8444/a/../mcp?connection={IDS['studio']}"}},
        {"mine": {"url": f"{ORIGIN}/mcpx"}},
        {"mine": {"url": "not a url"}},
        [],
        None,
    ]
    c.config(executor_config(homes=one))
    for value in servers:
        c.write("lab/.claude.json", {"mcpServers": value})
        c.run("plan")
    c.write("lab/.claude.json", "[]")
    c.run("plan")
    c.write("lab/.claude.json", {})
    for config in (
        executor_config(homes=one, origin="http://e.test"),
        executor_config(homes=one, origin="https://u:p@e.test"),
        executor_config(homes=one, origin="https://e.test/"),
        executor_config(homes=one, origin="https://e.test/path"),
        executor_config(homes=one, origin="https://e.test?x=1"),
        executor_config(homes=one, origin="nonsense"),
        executor_config(homes=one, access='lab = ["nope"]'),
        executor_config(homes=one, access='lab = ["lab", "lab"]'),
        executor_config(homes=one, access='studio = ["lab"]'),
        executor_config('homes = ["nope/*"]', homes=one),
        executor_config('mcpRemote = { executable = "/r", homes = ["lab/claude"] }', homes=one),
        executor_config('mcpRemote = { executable = "/r", homes = [], connections = ["nope"] }', homes=one),
        executor_config(homes=[("lab", "zed", "~/zed")]),
    ):
        c.config(config)
        c.run("plan")


ROUTE = "studio/vendor/nova"
ACTIVE = f'model = "{ROUTE}"\nmodel_provider = "cpa-studio"\nmodel_context_window = 500000\n'
CODEX = f"""
[homes."studio/codex"]
harness = "codex"
path = "~/profiles/studio/codex"
scope = "studio"

[homes."team/codex"]
harness = "codex"
path = "~/profiles/team/codex"
scope = "team"

[homes."default/codex"]
harness = "codex"
path = "~/.codex"
scope = "team"
role = "default"

[modules.codex]
%s

[modules.codex.scopes.studio.config]
model = "{ROUTE}"
model_reasoning_effort = "high"
web_search = "live"
model_auto_compact_token_limit = 200000
agents = {{ default_subagent_model = "studio/vendor/mini", default_subagent_reasoning_effort = "low" }}

[modules.codex.scopes.studio.models]
"{ROUTE}" = {{ context_window = 500000, auto_compact_token_limit = 400000 }}
"studio/retired" = {{ context_window = 1 }}

[modules.codex.scopes.team.config]
model = "team/atlas"
"""


def codex_files(c, gateway=None):
    c.write("profiles/studio/codex/config.toml", f"# mine\n{ACTIVE}\n[mcp_servers.x]\ncommand = 'y'\n")
    c.write("profiles/team/codex/config.toml", "# unchanged\n")
    c.write(".codex/config.toml", 'model = "old"\nweb_search = "cached" # own\n')
    c.write("profiles/studio/catalogs/codex-catalog.json", {"models": [{"slug": ROUTE, "context_window": 300000, "max_context_window": 872000}, {"slug": "studio/vendor/mini"}]})
    c.write("profiles/team/catalogs/codex-catalog.json", '{"models":[{"slug":"team/atlas"}]}')
    if gateway is not None:
        c.write("profiles/gateway.json", gateway)


@scenario
def codex_preferences(c):
    c.config(CODEX % "")
    c.run("plan")
    codex_files(c)
    c.run("plan", "--json")
    c.run("apply", "--yes")
    c.run("plan", "--check")


@scenario
def codex_with_cpa(c):
    c.config(CODEX % 'cpa = { root = "~/profiles/" }')
    codex_files(c)
    c.run("plan")
    for gateway in (
        {},
        {"proxy_only": True, "manage_default_homes": False},
        {"proxy_only": 1, "manage_default_homes": "yes"},
        {"proxy_only": True, "manage_default_homes": True, "default_proxy_scope": "studio"},
        {"proxy_only": True, "manage_default_homes": True, "default_proxy_scope": "unknown"},
        {"proxy_only": True, "manage_default_homes": True, "default_proxy_scope": 1},
        [],
    ):
        codex_files(c, gateway)
        c.run("plan")
    codex_files(c, {"proxy_only": True, "manage_default_homes": True, "default_proxy_scope": "studio"})
    c.run("apply", "--yes")
    c.run("plan", "--check")
    c.write("profiles/studio/catalogs/codex-catalog.json", {"models": [{"slug": ROUTE, "max_context_window": 100}]})
    c.run("plan")
    c.write("profiles/studio/catalogs/codex-catalog.json", {"models": [{"slug": ROUTE, "max_context_window": 900000}]})
    c.run("plan")
    c.write("profiles/studio/catalogs/codex-catalog.json", {"models": [{"slug": ROUTE, "context_window": 900000}] * 2})
    c.run("plan")
    c.write("profiles/studio/catalogs/codex-catalog.json", {"model": []})
    c.run("plan")


@scenario
def codex_features_module(c):
    codex_files(c)
    sets = (
        'features = [{ homes = ["studio/*"], flags = { demo = true } }, { homes = ["studio/codex"], flags = { demo = true, other = false } }, { homes = ["team/codex"], flags = { demo = false } }]',
        'features = [{ flags = { demo = true } }, { homes = ["studio/codex"], flags = { demo = false } }]',
        'features = [{ homes = ["nope"], flags = { demo = true } }]',
        'homes = ["persnal/codex"]',
        'homes = ["team/*"]',
    )
    for extra in sets:
        c.config(CODEX % extra)
        c.run("plan")
    c.config(CODEX % sets[0])
    c.run("apply", "--yes")
    c.run("plan", "--check")
    c.config((CODEX % "").replace('"studio/vendor/mini"', '"team/mini"'))
    c.run("plan")


GATEWAY = """[model_providers.cpa-team]
base_url = "https://team.example.invalid/v1"

[model_providers.cpa-studio]
name = "Studio gateway"
base_url = "https://studio.example.invalid/v1/"
env_key = "CPA_API_KEY" # owned by the gateway client
"""


@scenario
def codex_gateway_catalogs(c):
    c.config(CODEX % 'homes = ["team/codex"]\ngatewayCatalogs = { homes = ["studio/codex"] }')
    codex_files(c)
    config = "profiles/studio/codex/config.toml"
    c.write(config, f'{ACTIVE}model_catalog_json = "/existing.json"\n\n{GATEWAY}')
    c.run("plan", "--json")
    c.run("apply", "--yes")
    c.run("plan", "--check")
    for text in (
        f'model = "x"\n{GATEWAY}',
        f'{ACTIVE}[model_providers.other]\nbase_url = "https://e.invalid"\n',
        f'{ACTIVE}[model_providers.cpa-studio]\nname = "x"\n',
        *(f'{ACTIVE}[model_providers.cpa-studio]\nbase_url = "{url}"\n' for url in ("file:///c", "https://u@e.invalid/v1", "https://e.invalid/v1?x", "https://e.invalid/v1#", "http://E.invalid:80", "/v1")),
    ):
        c.write(config, text)
        c.run("plan")
    for extra in ('gatewayCatalogs = { homes = ["default/codex"] }', 'gatewayCatalogs = { homes = ["nope"] }'):
        c.config(CODEX % extra)
        c.run("plan")


FAKE_CODEX = r"""#!/usr/bin/env python3
# A stand-in Codex CLI. It runs with an isolated environment, so its settings path is fixed.
import json, os, sys, time, urllib.request
settings = json.load(open("%s/bin/codex.json"))
args = sys.argv[1:]
open("%s/log", "a").write("codex " + args[0] + "\n")
if args[0] == "--version":
    print("codex-cli " + settings["version"])
elif args[0] == "debug":
    print(json.dumps({"models": [{"slug": "bundled-model", "context_window": 272000, "ratio": 1.0, "note": "é"}]}))
elif args[0] == "exec" and settings.get("hang"):
    time.sleep(20)
elif args[0] == "exec":
    config, model = {}, ""
    for i, word in enumerate(args):
        if word == "-c":
            key, value = args[i + 1].split("=", 1)
            config[key] = value
        if word == "-m":
            model = args[i + 1]
    catalog = json.load(open(json.loads(config["model_catalog_json"]))) if "model_catalog_json" in config else {"models": []}
    entry = next((m for m in catalog["models"] if m["slug"] == model), None)
    text = lambda value: {"type": "input_text", "text": value}
    content = [[text(entry["base_instructions"] if entry else "Fallback base instructions")], [text("permissions")], [text(args[-1])]]
    tools = [{"type": "function", "name": "exec_command"}, {"type": "namespace", "name": "multi_agent_v1"}]
    if entry and settings.get("mode") != "no-search":
        content[1].append(text("<tools>\nDeferred tool namespaces:\n- multi_agent_v1: agents\n</tools>"))
        tools = [tools[0], {"type": "tool_search"}]
    if entry and settings.get("mode") == "edit-base":
        content[0][0]["text"] = "edited"
    roles = ["developer", "developer", "user"]
    body = {"model": model, "instructions": "", "input": [{"id": "r%%d" %% i, "type": "message", "role": r, "content": p} for i, (r, p) in enumerate(zip(roles, content))], "tools": tools}
    base = json.loads(config["model_providers.probe.base_url"])
    for _ in range(settings.get("requests", 1)):
        request = urllib.request.Request(base + "/responses", json.dumps(body).encode(), {"content-type": "application/json"})
        assert b"response.completed" in urllib.request.urlopen(request).read()
    window = entry["context_window"] * entry["effective_context_window_percent"] // 100 if entry else min(272000, int(config["model_context_window"])) * 95 // 100
    sessions = os.environ["CODEX_HOME"] + "/sessions/2026/11"
    os.makedirs(sessions, exist_ok=True)
    with open(sessions + "/rollout.jsonl", "w") as out:
        out.write(json.dumps({"payload": {"type": "session_meta"}}) + "\n" + json.dumps({"type": "event_msg", "payload": {"type": "token_count", "info": {"model_context_window": window}}}) + "\n")
    if entry and settings.get("mutate"):
        value = json.load(open(settings["mutate"]))
        value["models"][0]["max_context_window"] += 1
        json.dump(value, open(settings["mutate"], "w"))
else:
    sys.exit(2)
"""

DESCRIPTOR = f"""
[homes."studio/codex"]
harness = "codex"
path = "~/profiles/studio/codex"
scope = "studio"

[modules.codex]
cpa = {{ root = "~/profiles" }}
descriptorCatalogs = [{{ home = "studio/codex", route = "{ROUTE}", codexVersion = "0.171.0", state = "~/private" }}]

[modules.codex.scopes.studio]
config = {{ model = "{ROUTE}" }}
models = {{ "{ROUTE}" = {{ context_window = 500000 }} }}
"""


def fake_codex(c, **settings):
    c.write(c.bin / "codex", FAKE_CODEX % (c.root, c.root), 0o755)
    c.write(c.bin / "codex.json", {"version": "0.171.0", **settings})


def descriptor_files(c, **settings):
    fake_codex(c, **settings)
    c.config(DESCRIPTOR)
    c.write("profiles/gateway.json", {"binaries": {"codex": str(c.bin / "codex")}})
    c.write("profiles/studio/codex/config.toml", ACTIVE)
    c.write("profiles/studio/catalogs/codex-catalog.json", {"models": [{"slug": ROUTE, "context_window": 500000, "max_context_window": 872000}]})


@scenario
def codex_descriptor_catalog(c):
    descriptor_files(c)
    config = "profiles/studio/codex/config.toml"
    c.run("run", "codex", "catalog-status")
    c.run("run", "codex", "catalog-generate")
    c.run("run", "codex", "catalog-generate", "--yes")
    c.run("run", "codex", "catalog-status")
    c.run("run", "codex", "catalog-enable", "--yes", "--target", "studio/codex")
    c.run("run", "codex", "catalog-status")
    enabled = c.path(config).read_text()
    c.write(config, ACTIVE)
    c.run("run", "codex", "catalog-status")
    c.run("apply", "--yes")
    fake_codex(c, version="0.172.0")
    c.run("run", "codex", "catalog-status")
    c.run("plan")
    fake_codex(c)
    c.write(config, enabled)
    c.run("run", "codex", "catalog-disable", "--yes")
    c.run("run", "codex", "catalog-disable", "--yes")
    c.run("run", "codex", "catalog-status", "--target", "nope")
    c.write(config, ACTIVE + 'model_catalog_json = "/foreign.json"\n')
    c.run("run", "codex", "catalog-disable", "--yes")
    c.run("plan")


@scenario
def codex_descriptor_refusals(c):
    for settings in ({"mode": "edit-base"}, {"mode": "no-search"}, {"version": "0.170.0"}, {"requests": 2}, {"mutate": str(c.home / "profiles/studio/catalogs/codex-catalog.json")}):
        descriptor_files(c, **settings)
        c.run("run", "codex", "catalog-enable", "--yes")
    descriptor_files(c)
    for text in (
        ACTIVE.replace("cpa-studio", "cpa-team"),
        ACTIVE.replace("500000", "272000"),
        ACTIVE + 'model_catalog_json = "/x"\n',
        ACTIVE + "model_auto_compact_token_limit = 200000\n",
    ):
        c.write("profiles/studio/codex/config.toml", text)
        c.run("run", "codex", "catalog-generate", "--yes")
    c.write("profiles/studio/codex/config.toml", ACTIVE)
    c.mkdir("private")
    c.path("private").chmod(0o755)
    c.run("run", "codex", "catalog-generate", "--yes")


@scenario
def codex_descriptor_interrupted(c):
    descriptor_files(c, hang=True)
    log = c.root / "log"
    c.interrupt("run", "codex", "catalog-generate", "--yes", after=5.0, ready=lambda: log.exists() and "codex exec\n" in log.read_text())


DISCOVERY = """
[homes."studio/opencode"]
harness = "opencode"
path = "~/opencode"
scope = "studio"

[homes."studio/pi"]
harness = "pi"
path = "~/pi"
scope = "studio"

[modules.cliproxyapi-discovery]
refreshLock = "~/locks/refresh"
opencode = [{ home = "studio/opencode", package = "@example/oc@0.1.0", providerId = "gw", retireStaticModels = true }]
pi = [{ home = "studio/pi", package = "@example/pi@0.1.0", providerId = "cli", command = ["~/launch", "--flag"], retireStaticModels = true }]
"""


@scenario
def discovery_projection(c):
    c.config(DISCOVERY)
    c.run("plan")
    c.write("opencode/opencode.json", '{"plugins":["other@2.0.0",{"package":"@example/oc@0.0.9","options":{"a":1.0}}],"provider":{"gw":{"models":{}},"unrelated":{}},"model":"gw/x"}')
    c.write("pi/settings.json", {"packages": ["npm:@example/pi@0.1.0"], "defaultModel": "x"})
    c.write("pi/models.json", {"providers": {"cli": {"api": "x", "models": [], "modelOverrides": {"studio/nova": {"name": "Nova"}}}, "unrelated": {}}})
    c.run("plan", "--json")
    c.run("apply", "--yes")
    c.run("plan", "--check")
    c.write("pi/models.json", {"providers": {"cli": {"api": "x", "models": [], "modelOverrides": {}}, "unrelated": {}}})
    c.write("opencode/opencode.json", {"plugins": ["other@2.0.0"], "x": 1e21})
    c.run("apply", "--yes")
    for name, value in (
        ("pi/settings.json", {"packages": [{"source": "npm:@example/pi@0.1.0"}]}),
        ("pi/settings.json", {"packages": "x"}),
        ("pi/settings.json", {"packages": ["npm:@example/pi@0.1.0"]}),
        ("pi/cliproxyapi-discovery.json", {"apiKey": "x"}),
        ("pi/cliproxyapi-discovery.json", {}),
        ("pi/models.json", {"providers": []}),
        ("pi/models.json", {"providers": {"cli": {"modelOverrides": 1}}}),
        ("pi/models.json", {}),
        ("opencode/opencode.json", {"plugins": ["@example/oc@1.0.0", "@example/oc@2.0.0"]}),
        ("opencode/opencode.json", {"plugin": ["@example/oc@1.0.0"]}),
        ("opencode/opencode.json", {"plugins": {}}),
    ):
        c.write(name, value)
        c.run("plan")


@scenario
def discovery_pi_install(c):
    c.config(DISCOVERY)
    c.write("launch", f'#!/bin/sh\necho "launch $* $PI_CODING_AGENT_DIR $CI $PWD" >> {c.root}/log\n[ -f "$HOME/ok" ] && printf \'{{"packages":["npm:@example/pi@0.1.0"]}}\' > "$PI_CODING_AGENT_DIR/settings.json"\nexit 0\n', 0o755)
    c.run("run", "cliproxyapi-discovery", "pi-install", "--yes")
    c.run("run", "cliproxyapi-discovery", "pi-install", "--target", "studio/pi")
    c.run("run", "cliproxyapi-discovery", "pi-install", "--target", "studio/pi", "--yes")
    c.write("pi/settings.json", {})
    c.run("run", "cliproxyapi-discovery", "pi-install", "--target", "studio/pi", "--yes")
    c.write("ok", "")
    c.run("run", "cliproxyapi-discovery", "pi-install", "--target", "studio/pi", "--yes")


# --- Native operations ---


@scenario
def native_operations(c):
    c.config(
        '[modules.t3.settings]\ncommand = ["~/native", "a b"]\napplyArgs = ["--refresh"]\n\n'
        '[modules.skill-home]\ncommand = ["{home}/native", "~/x"]\nbootstrap = true\n\n[modules.cpa]\ncommand = ["~/cpa"]\n'
    )
    c.write("native", '#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done\necho err >&2\n[ -f "$HOME/fail" ] && exit 9\nexit 0\n', 0o755)
    c.write("cpa", '#!/bin/sh\nmode=preview; [ "$1" = --apply ] && mode=apply\n[ -f "$HOME/mode" ] && mode=$(cat "$HOME/mode")\n[ -f "$HOME/fail" ] && exit 5\nprintf \'{"mode":"%s","changedFiles":1,"profiles":["fixture-only"],"shared":"not printed"}\' "$mode"\n', 0o755)
    c.run("run", "-", "-")
    for operation in ("t3 settings-plan", "t3 settings-status", "t3 settings-apply", "t3 settings-apply --yes", "skill-home bootstrap", "skill-home bootstrap --yes", "cpa plan", "cpa plan --yes", "cpa refresh --yes", "t3 settings-plan --target x", "t3 nope", "t3 toString"):
        c.run("run", *operation.split())
    c.write("fail", "")
    c.run("run", "t3", "settings-plan")
    c.run("run", "cpa", "refresh", "--yes")
    c.path("fail").unlink()
    for mode in ("apply", "other"):
        c.write("mode", mode)
        c.run("run", "cpa", "plan", "--yes")
    c.config('[modules.t3]\n[modules.skill-home]\ncommand = ["x"]\n[modules.cpa]\ncommand = ["~/nope"]\n')
    c.run("run", "t3", "settings-plan")
    c.run("run", "skill-home", "bootstrap", "--yes")
    c.run("run", "cpa", "plan", "--yes")


@scenario
def codex_features_preview(c):
    policy = c.write("policy.toml", "[features]\nzeta = true\nalpha = false\na_b = true\na1 = true\ngone = true\nmissing = true\n")
    table = "alpha                stable             true\nzeta                 under development  false\na_b                  experimental       true\na1                   stable             true\ngone                 removed            false\n"
    c.write(c.bin / "codex", f'#!/bin/sh\necho "$CODEX_HOME $PWD $*" >> {c.root}/log\n[ -f "$CODEX_HOME/out" ] && cat "$CODEX_HOME/out" && exit 0\nprintf "%s" "{table}"\n', 0o755)
    c.write("one/config.toml", "[features]\nzeta = true\nalpha = true\na_b = true\n")
    c.write("two/config.toml", "[features]\nalpha = 1\n")
    c.write("three/config.toml", "features = 1\n")
    c.write("four/config.toml", "")
    c.write("four/out", "garbage here\n")
    c.write("five/config.toml", "bad")
    base = ["codex-features", "preview", "--policy", policy, "--executable", c.bin / "codex"]
    c.run(*base, "--home", c.home / "one")
    c.run(*base, *(x for n in ("one/", "two", "three", "four", "five", "six", "one") for x in ("--home", c.home / n)))
    c.write("policy.toml", "[features]\na_b = true\n")
    c.run(*base, "--home", c.home / "one")
    for text in ("[features]\n", "[features]\nA = true\n", "[features]\na = 1\n", "x = 1\n[features]\na = true\n", "bad"):
        c.write("policy.toml", text)
        c.run(*base, "--home", c.home / "one")


SERVICE = """
[homes."test/opencode"]
harness = "opencode"
path = "~/config"
scope = "test"

[modules.opencode-service]
services = [{ home = "test/opencode", label = "test.service", launcher = "~/bin & co/opencode", stateHome = "~/state", port = 61374, searchPath = ["/usr/bin", "/a b%h"] }]
"""


def unit_path():
    return "Library/LaunchAgents/test.service.plist" if PLATFORM == "darwin" else ".config/systemd/user/test.service.service"


def supervisor(c, active):
    c.stub("launchctl", f'case "$1" in print) [ -f {c.root}/active ];; bootstrap|kickstart) touch {c.root}/active;; esac')
    c.stub("systemctl", f'case "$2" in is-active) [ -f {c.root}/active ];; enable|restart) touch {c.root}/active;; esac')
    if active:
        (c.root / "active").write_text("")


def opencode_server(c, sessions=None, version="1.2.3", pid=4242, registered=4242):
    import base64

    expected = "Basic " + base64.b64encode(b"opencode:fixture-placeholder").decode()

    def respond(method, path, headers):
        if headers.get("Authorization") != expected:
            return 401, {}
        if path == "/api/info":
            return 200, {"pid": pid, "version": version}
        if path == "/api/session/active":
            return 200, {"data": sessions if sessions is not None else []}
        return 200, {"data": [{"providerID": "demo", "id": "home/luna"}]}

    c.serve(61374, respond)
    c.write("state/opencode/service.json", {"url": "http://127.0.0.1:61374", "password": "fixture-placeholder", "pid": registered, "version": version})


@scenario
def opencode_service_units(c):
    c.config(SERVICE)
    supervisor(c, False)
    c.run("plan")
    c.run("run", "opencode-service", "install", "--yes")
    c.run("run", "opencode-service", "install", "--target", "test/opencode", "--yes")
    c.run("plan", "--check")
    c.run("run", "opencode-service", "load", "--target", "test/opencode", "--yes")
    c.write(unit_path(), "user-owned")
    c.run("plan")
    c.run("run", "opencode-service", "install", "--target", "test/opencode", "--yes")
    for settings in ('{"port":61375}', '{"hostname":"0.0.0.0"}', '{"remote":true}', '{"env":{"XDG_X":"1"}}', '{"port":"x"}', "bad", '{"port":61374,"remote":false,"env":{"A":"1"}}'):
        c.write("config/service.json", settings)
        c.run("plan")


@scenario
def opencode_service_lifecycle(c):
    c.config(SERVICE)
    supervisor(c, False)
    c.write("bin & co/opencode", "#!/bin/sh\n", 0o755)
    c.run("run", "opencode-service", "install", "--target", "test/opencode", "--yes")
    opencode_server(c)
    c.run("run", "opencode-service", "restart-idle", "--target", "test/opencode", "--yes")
    c.run("run", "opencode-service", "load", "--target", "test/opencode", "--yes")
    (c.root / "active").write_text("")
    c.run("run", "opencode-service", "load", "--target", "test/opencode", "--yes")


@scenario
def opencode_service_busy(c):
    c.config(SERVICE)
    supervisor(c, True)
    c.write("bin & co/opencode", "#!/bin/sh\n", 0o755)
    c.run("run", "opencode-service", "install", "--target", "test/opencode", "--yes")
    opencode_server(c, sessions={"a": 1})
    c.run("run", "opencode-service", "restart-idle", "--target", "test/opencode", "--yes")


# --- Status ---

STATUS = """
[bootstrap]
directory = "."

[status]
applyTask = "apply setup"
versions = ["demo"]
origin = { url = "https://example.invalid/h.git", branch = "main" }

[[status.hosts]]
name = "Here"
os = "%s"
schedule = { launchd = "com.demo", systemd = "demo.timer" }
disks = [{ path = "~", threshold = 101 }, { path = "~/missing", label = "Gone" }]
tcp = [{ name = "Open", port = 61380, address = "127.0.0.1" }, { name = "Closed", port = 61381, address = "127.0.0.1", fix = "Start it." }, { name = "Lost", port = 1, addressCommand = ["nope", "x"] }]
mounts = [{ name = "Volume", path = "~/volume" }]

[[status.hosts]]
name = "Peer"
os = "%s"
ssh = "peer"
"""


def status_stubs(c, healthy=True):
    history = [{"started_at": ago(5 if healthy else 90), "status": "ok", "exit_code": 0, "duration_ms": 1234}, {"started_at": ago(3000), "status": "failed", "exit_code": 1, "duration_ms": None}]
    sync = {"origin": "https://example.invalid/h.git", "branch": "main", "last_fetch": ago(5), "declarations_changed": True}
    if not healthy:
        sync.update({"branch": "x", "conflicts": [["a", "b"]], "last_error": "line looks like a secret", "application_failure": "x", "validation_error": "y", "last_fetch": None, "pending_applications": ["z"]})
    dot = {
        "files": [{"state": "applied"}] + ([] if healthy else [{"state": "modified"}]),
        "edits": [{"state": "tracked"}],
        "orphaned": None if healthy else [1],
        "history": {"enabled": True, "watcher": "running" if healthy else "stopped", "unsaved": [] if healthy else None, "sync": sync, "health": {"watcher": {"last_reconcile": ago(1), "consecutive_failures": 0}}},
    }
    tools = {"a": [{"installed": True}], "b": [{"installed": healthy}]}
    c.write("history.json", history)
    c.write("dot.json", dot)
    c.write("tools.json", tools)
    c.stub(
        "mise",
        'case "$*" in --version) echo "2026.12.1 linux";; *"tasks history"*) cat "$HOME/history.json";; *"dot status"*) cat "$HOME/dot.json";; *"ls --current"*) cat "$HOME/tools.json";; *exec*) echo "demo v1.2.3-x";; *) exit 3;; esac',
        log=False,
    )
    # A real peer reports itself with the same command.
    snapshot = {"host": "Peer", "checkedAt": "2026-01-01T00:00:00.000Z", "checks": [{"name": "Apply", "state": "ok", "detail": "fine", "action": "", "fix": ""}], "versions": {"mise": "1.0.0"}, "disks": [{"path": "/", "percent": 5, "freeGib": 10.5}], "recent": [], "extra": 1}
    c.write("peer.json", snapshot)
    c.stub("ssh", 'cat "$HOME/peer.json"; exit 1')
    c.stub("launchctl", 'if [ "$1" = print-disabled ]; then echo "disabled services = {}"; exit 0; fi; printf "  type = LaunchAgent\\n  last exit code = 0\\n"', log=False)
    c.stub("systemctl", 'printf "LoadState=loaded\\nActiveState=active\\nUnitFileState=enabled\\n"', log=False)
    c.stub("df", 'printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 1000000000 1 250000000 1%% /\\n"', log=False)
    c.stub("osascript", log=True)


@scenario
def status_reports(c):
    other = "linux" if PLATFORM == "darwin" else "darwin"
    c.config(STATUS % (PLATFORM, other))
    status_stubs(c)
    c.serve(61380, lambda *_: (200, {}))
    c.run("status")
    c.run("status", "--json")
    c.run("status", "--local", "--json")
    c.run("status", "--local")
    c.run("status", "--notify")
    c.run("status", "--dashboard", "~/dash", "--notify")
    c.run("status", "--dashboard", "~/dash", "--notify")
    status_stubs(c, healthy=False)
    c.write("peer.json", "not json")
    c.run("status")
    c.run("status", "--dashboard", "~/dash", "--notify")


@scenario
def status_without_native_answers(c):
    c.config(f'[status]\napplyTask = "apply"\n\n[[status.hosts]]\nname = "Here"\nos = "{PLATFORM}"\nschedule = {{ launchd = "a", systemd = "b" }}\n')
    for name in ("mise", "launchctl", "systemctl"):
        c.stub(name, "echo garbage; exit 4", log=False)
    c.run("status", "--json")
    c.stub("mise", "echo '{}'", log=False)
    c.run("status")
    c.config(f'[status]\napplyTask = "a"\n\n[[status.hosts]]\nname = "A"\nos = "{PLATFORM}"\n\n[[status.hosts]]\nname = "B"\nos = "{PLATFORM}"\nhostname = "elsewhere"\n')
    c.run("status")


@scenario
def status_with_a_noisy_peer(c):
    c.reserve_port(61380)
    c.config(STATUS % (PLATFORM, "linux" if PLATFORM == "darwin" else "darwin"))
    status_stubs(c)
    # Endless output makes the peer unknown rather than filling memory.
    c.stub("ssh", "exec yes")
    c.run("status", timeout=40)


@scenario
def status_paths_outside_ascii(c):
    c.reserve_port(61380)
    c.mkdir("grüße 😀")
    c.config((STATUS % (PLATFORM, "linux" if PLATFORM == "darwin" else "darwin")).replace('directory = "."', 'directory = "~/grüße 😀"').replace("apply setup", "größe"))
    status_stubs(c)
    c.run("status", "--local", "--json")


CODEX_STATUS = f"""
[status]
applyTask = "apply"

[[status.hosts]]
name = "Here"
os = "{PLATFORM}"
"""


@scenario
def status_from_modules(c):
    codex_files(c)
    c.config(CODEX_STATUS + (CODEX % 'gatewayCatalogs = { homes = ["studio/codex", "team/codex"] }') + SERVICE)
    status_stubs(c)
    event = lambda kind, payload: json.dumps({"timestamp": "2026-11-24T14:10:00Z", "ordinal": 1, "type": kind, "payload": payload})
    count = lambda window: event("event_msg", {"type": "token_count", "info": {"model_context_window": window}})
    day = "profiles/studio/codex/sessions/2026/11/24"
    c.write(f"{day}/rollout-2026-11-24T10-00-00-a.jsonl", count(475000) + "\n")
    c.write(f"{day}/rollout-2026-11-24T11-00-00-b.jsonl", "\n".join([event("response_item", {"type": "token_count", "info": {"model_context_window": 1}}), count(None), count(258400), count(475000)]))
    c.run("status", "--local", "--json")
    c.write(f"{day}/rollout-2026-11-24T12-00-00-c.jsonl", "x" * 200000 + "\n" + count(1475000) + "\n")
    opencode_server(c)
    c.run("status", "--local", "--json")
    opencode_mismatch = c.path("state/opencode/service.json")
    opencode_mismatch.chmod(0o644)
    c.run("status", "--local", "--json")


# --- Project inventory ---


def git(cwd, *args):
    environment = {"PATH": "/usr/bin:/bin", "HOME": str(cwd.parent), "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, env=environment)


def project_files(c):
    checkout, worktree = c.home / "source checkout", c.home / "task checkout"
    checkout.mkdir()
    git(checkout, "init", "-q")
    git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial")
    git(checkout, "remote", "add", "origin", "git@github.com:Garden-Tools/sprout.git")
    git(checkout, "worktree", "add", "--detach", str(worktree))
    independent = c.home / "second clone"
    independent.mkdir()
    git(independent, "init", "-q")
    git(independent, "remote", "add", "origin", "https://user@github.com/garden-tools/sprout.git")
    common = str(checkout / ".git")
    scope = {"id": "garden", "kind": "organization", "match": "github.com/garden-tools", "origin": "github.com/garden-tools/sprout"}
    skill_root = str(c.home / "studios/one/skills/checklist")
    placements = [{"destination": skill_root, "entry": "checklist", "folder": "checklist", "profile": "studio", "provider": "codex", "target": "studio-codex", "project": None}]
    for cwd in (checkout, worktree):
        for folder in ("style", "new-task", "existing", "tracked"):
            relative = f".agents/skills/{folder}"
            placements.append({
                "destination": str(cwd / relative), "entry": folder, "folder": folder, "profile": "shared", "provider": "agents", "target": "sprout-agents", "extra": 1,
                "project": {"cwd": str(cwd), "relative": relative, "common": common, "exclude": common + "/info/exclude", "pattern": "/" + relative, "scope": scope},
            })
    intent = {"version": 1, "state": "configured", "machine": "workstation", "enrollment": "enrolled", "catalogRevision": "a" * 40, "bindings": [{"id": "sprout", "path": str(checkout), "common": common, "scope": scope, "worktrees": [str(checkout), str(worktree)]}], "placements": placements}
    style = str(worktree / ".agents/skills/style")
    c.write("managed/style/SKILL.md", "## Local\n")
    c.write(worktree / ".agents/skills/existing/SKILL.md", "## Unmanaged\n")
    c.write(worktree / ".agents/skills/tracked/SKILL.md", "## Tracked\n")
    os.symlink(c.home / "managed/style", style)
    (checkout / ".git/info/exclude").write_text("/.agents/skills/style\n")
    git(worktree, "add", "-f", ".agents/skills/tracked/SKILL.md")
    receipt = {"entry": "style", "target": "sprout-agents", "profile": "shared", "provider": "agents", "project": {"cwd": str(worktree), "scope": scope}, "link": str(c.home / "managed/style")}
    old = str(worktree / ".agents/skills/old")
    status = {
        "version": 1, "checkedAt": "2026-01-01", "interrupted": [],
        "state": {"machine": "workstation", "paths": {skill_root: {"entry": "checklist", "target": "studio-codex", "profile": "studio", "provider": "codex", "link": str(c.home / "managed/checklist")}, style: receipt, old: {**receipt, "entry": "old", "project": {"cwd": str(worktree)}, "link": None}}},
        "observations": {skill_root: {"state": "aligned"}, style: {"state": "aligned"}, old: {"state": "odd"}},
        "bootstrap": {"machine": "workstation"},
    }
    c.write("intent.json", intent)
    c.write("status.json", status)
    # Status and intent may be read in either order, so each keeps its own log.
    c.write("skill-home", f'#!/bin/sh\necho "skill-home $*" >> "$HOME/log-$1"\n[ -f "$HOME/fail-$1" ] && exit 3\ncat "$HOME/$1.json"\n', 0o755)
    c.config('[modules.skill-home]\ncommand = ["~/skill-home"]\n')
    return checkout, worktree, independent, intent, status


@scenario
def project_plans(c):
    checkout, worktree, independent, intent, _ = project_files(c)
    c.run("project-plan", "--checkout", worktree)
    c.run("project-plan", "--checkout", independent)
    c.run("project-plan", "--checkout", worktree, "--config", "draft.json", "--machine", "w")
    c.run("project-plan", "--checkout", checkout / ".git")
    intent["placements"] = [p for p in intent["placements"] if p["folder"] != "tracked"]
    c.write("intent.json", intent)
    c.run("project-plan", "--checkout", worktree)
    for value in ({"version": 1, "state": "not-configured"}, {"version": 2}, None, "bad"):
        c.write("intent.json", json.dumps(value) if value != "bad" else "bad")
        c.run("project-plan", "--checkout", worktree)
    c.write("fail-intent", "")
    c.run("project-plan", "--checkout", worktree)
    c.config("")
    c.run("project-plan", "--checkout", worktree)


@scenario
def project_inventories(c):
    checkout, worktree, independent, intent, status = project_files(c)
    c.run("project-inventory", "--checkout", worktree)
    c.run("project-inventory", "--checkout", checkout)
    c.run("project-inventory", "--checkout", independent)
    intent["enrollment"] = "changed"
    for placement in intent["placements"]:
        if placement["entry"] == "style":
            placement["project"]["scope"] = {**placement["project"]["scope"], "id": "moved"}
    c.write("intent.json", intent)
    c.run("project-inventory", "--checkout", worktree)
    c.write("fail-intent", "")
    c.run("project-inventory", "--checkout", worktree)
    c.path("fail-intent").unlink()
    status["state"]["machine"] = "elsewhere"
    c.write("status.json", status)
    c.run("project-inventory", "--checkout", worktree)
    c.write("status.json", "[]")
    git(checkout, "remote", "remove", "origin")
    c.run("project-inventory", "--checkout", worktree)
    git(checkout, "remote", "add", "origin", "https://github.com/a/b.git")
    git(checkout, "config", "url.https://mirror.invalid/.insteadOf", "https://github.com/")
    c.config("")
    c.run("project-inventory", "--checkout", worktree)


def t3_server(c, projects, instances, providers, protocol=2, outcome="ok"):
    c.write(".t3/userdata/server-runtime.json", {"origin": "http://127.0.0.1:61390"})
    c.write(".t3/bin/t3", f'#!/bin/sh\nprintf "%s\\n" "t3 $*" >> {c.root}/log\n[ "$3" = issue ] && printf \'{{"sessionId":"fixture-id","token":"fixture-token"}}\'\nexit 0\n', 0o755)

    def respond(method, path, headers):
        if path == "/.well-known/t3/environment":
            return 200, {"environmentId": "fixture-environment", "orchestrationProtocolVersion": protocol}
        if path == "/api/auth/websocket-ticket" and method == "POST" and headers.get("Authorization") == "Bearer fixture-token":
            if outcome == "silent":
                time.sleep(4)
            if outcome == "redirect":
                return 307, {}, [("Location", "/unexpected")]
            if outcome == "oversized":
                return 200, b"x" * (1024 * 1024 + 1)
            return 200, {"ticket": "fixture ticket/&secret"}
        return 404, {}

    def websocket(frames, calls):
        requests = {}
        while len(requests) < 3:
            frame = json.loads(frames.receive())
            assert frame["payload"] == {} and frame["headers"] == []
            requests[frame["tag"]] = frame["id"]
        config, active, archived = (requests[tag] for tag in ("server.getConfig", "orchestration.subscribeShell", "orchestration.getArchivedShellSnapshot"))
        leave = lambda request, value: {"_tag": "Exit", "requestId": request, "exit": {"_tag": "Success", "value": value}}
        if outcome == "reject":
            frames.send(json.dumps({"_tag": "Exit", "requestId": config, "exit": {"_tag": "Failure", "reason": "fixture-token"}}))
        elif outcome == "invalid":
            frames.send("bad JSON with fixture-ticket")
        else:
            frames.send(json.dumps([{"_tag": "Ping"}, {"_tag": "Chunk", "requestId": active, "values": [{"kind": "delta"}, {"kind": "snapshot", "snapshot": {"projects": projects}}]}]), split=True)
            frames.send(json.dumps(leave(archived, {"projects": []})))
            frames.send(json.dumps(leave(config, {"settings": {"providerInstances": instances}, "providers": providers, "padding": "é" * 70000})))
        while True:
            message = frames.receive()
            if message is None:
                break
            calls.append(json.loads(message)["_tag"])

    return c.serve(61390, respond, websocket)


@scenario
def project_harnesses(c):
    checkout, worktree, independent, _, _ = project_files(c)
    skills = [
        {"name": "style", "path": str(c.home / "managed/style/SKILL.md"), "scope": "project", "enabled": True},
        {"name": "existing", "path": str(worktree / ".agents/skills/existing/SKILL.md"), "scope": None, "description": "not reported"},
        {"name": "exact", "path": str(worktree / ".agents/skills/style/SKILL.md")},
        {"name": "bare"},
    ]
    projects = [
        {"id": "sprout", "workspaceRoot": str(checkout)}, {"id": "old", "workspaceRoot": str(worktree), "archivedAt": "x"},
        {"id": "gone", "workspaceRoot": str(worktree), "deletedAt": "x"}, {"id": "other", "workspaceRoot": str(independent)}, {"id": "none"},
    ]
    instances = {
        "studio-one": {"config": {"homePath": str(c.home / "studios/one")}, "displayName": "One"},
        "client": {"driver": "claudeAgent", "config": {"homePath": "relative", "binaryPath": "/bin/x"}, "enabled": False},
    }
    providers = [
        {"instanceId": "studio-one", "driver": "codex", "enabled": True, "installed": True, "status": "ready", "version": "1.0", "workspaceSnapshots": [{"cwd": str(checkout), "checkedAt": "2026-01-02", "skills": [{"name": "no"}]}, {"cwd": str(worktree), "checkedAt": "2026-01-01", "skills": skills}, {"bad": 1}]},
        {"instanceId": "extra", "driver": "opencode", "displayName": "Extra", "enabled": True, "installed": True, "status": "error"},
        {"instanceId": "hidden", "enabled": False},
    ]
    c.config('[modules.skill-home]\ncommand = ["~/skill-home"]\n[modules.t3]\n')
    c.run("project-inventory", "--checkout", worktree)
    server = t3_server(c, projects, instances, providers)
    c.run("project-inventory", "--checkout", worktree)
    c.steps.append({"calls": list(server.calls)})


def refused_t3(outcome="ok", protocol=2):
    def run(c):
        _, worktree, *_ = project_files(c)
        c.config("[modules.t3]\n")
        server = t3_server(c, [], {}, [], protocol, outcome)
        c.run("project-inventory", "--checkout", worktree)
        c.steps.append({"calls": [call for call in server.calls if "unexpected" in call]})

    return run


for _name, _options in {
    "t3_rejects": {"outcome": "reject"}, "t3_answers_nonsense": {"outcome": "invalid"}, "t3_redirects": {"outcome": "redirect"},
    "t3_answers_too_much": {"outcome": "oversized"}, "t3_speaks_another_protocol": {"protocol": 1},
}.items():
    SCENARIOS[_name] = refused_t3(**_options)


@scenario
def t3_interrupted(c):
    """An interrupted inspection still revokes its session."""
    _, worktree, *_ = project_files(c)
    c.config("[modules.t3]\n")
    server = t3_server(c, [], {}, [], outcome="silent")
    c.interrupt("project-inventory", "--checkout", worktree, after=5.0, ready=lambda: "POST /api/auth/websocket-ticket" in server.calls)


@scenario
def t3_on_another_machine(c):
    _, worktree, *_ = project_files(c)
    c.config('[modules.t3]\nhome = "~/t3"\n')
    for origin in ("https://example.invalid", "http://example.invalid", "http://user@127.0.0.1:1", ""):
        c.write("t3/userdata/server-runtime.json", {"origin": origin})
        step = c.run("project-inventory", "--checkout", worktree)
        step["stdout"] = json.dumps(json.loads(step["stdout"])["t3"])


# --- Hex (macOS) ---


@scenario
def hex_settings(c):
    c.config('[modules.hex]\nexecutable = "~/hex"\nlabel = "demo.hex"\nlegacyLabel = "old.hex"\nmodel = "demo/home/luna"\nservice = { stateHome = "~/state", port = 61374 }\n')
    initial = {"name": "Global", "ratio": 1.5, "post_processing": {"model": "old/provider", "enabled": False, "prompt": "Leave this"}}
    c.write("mode.json", json.dumps(initial))
    c.write(
        "hex",
        '#!/usr/bin/env python3\nimport json, sys\nkey = "dictation_processing.default_mode"\npath = "%s/mode.json"\nif sys.argv[2] == "get":\n    print(json.dumps({"status": "settings", "settings": [{"key": key, "writable": True, "value": json.load(open(path))}]}))\nelse:\n    json.dump(json.load(sys.stdin)[key], open(path, "w"))\n' % c.home,
        0o755,
    )
    supervisor(c, False)
    c.run("run", "hex", "model-plan")
    c.run("run", "hex", "model-apply", "--yes")
    opencode_server(c)
    c.run("run", "hex", "model-apply", "--yes")
    c.run("run", "hex", "model-plan")
    c.mkdir("Library/LaunchAgents")
    c.run("plan")
    c.run("run", "hex", "install", "--yes")
    c.run("run", "hex", "load", "--yes")
