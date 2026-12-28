// The orq configuration, merged in layers (each overrides the previous, key by key):
//   1. built-in defaults (DEFAULTS, below)
//   2. personal:  $ORQ_CONFIG, or <config dir>/config.toml | config.json
//   3. workspace: <workspace>/.orq/workspace.toml | workspace.json  (searched from -w or the current folder, upwards)
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { configDir, expand } from "./paths.js";

export type Obj = Record<string, unknown>;

export const DEFAULTS: Obj = {
  machine: {
    agent_mem_max: "5G", // memory cap per agent (node tools inside it get a V8 heap of this minus 1 GB)
    agent_swap_max: "1G",
    test_mem_max: "6G", // cap per test suite (orq verify, orq baseline)
    test_timeout_min: 20, // wall time per test command; 0 disables
    agent_priority: "low", // CPU/IO priority of agents: low (yield to the desktop when busy) | idle | normal (unchanged)
    mem_enforce: "auto", // auto (kernel cap where possible, else watchdog) | kernel | watchdog | off
    test_slots: 1, // test suites in parallel on the machine
    close_tab_after: 20, // seconds until a finished child tab closes (0 = never)
    tui_idle_close_min: 30, // minutes a finished -T agent waits, or an unstarted one fails (0 = never)
    tui_start_timeout_min: 10, // warn when a -T prompt has not started; fail at tui_idle_close_min (0 = off)
    tui: false, // children in the agent's own screen (-T) by default
    terminal: "auto", // where children show their output: auto (herdr, else tmux, else plain) | herdr | tmux | plain
  },
  agents: {}, // only agents declared here are available; run templates: built in for 5 (src/agents.ts), or `run = ...`
  policy: {
    verify: { red_green: "off" },
    // A run's own report to its conductor that it looks wrong (src/progress.ts): quiet_min = minutes with no
    // activity before it warns once per silence (0 = off, which also turns off the "blocked" signal); every_min =
    // a repeating status line at that interval while a turn is active (0 = off). Read once at launch.
    progress: { quiet_min: 15, every_min: 0 },
    child_mcp: [], // MCP server names children may use; all others are disabled for built-in agents
    quota_limit: 90, // also caps the 5h pick limit; marks ! in `orq quota --line`
    quota_week: 95, // weekly % from which an agent/account is skipped
    quota_5h: { simple: 90, medium: 85, heavy: 80 }, // same for the 5h window, per task level
    max_rounds: 2, // fix rounds before stopping and calling the user
    underclass_rounds: 2, // orq stats: review rounds a front reaches before it counts as under-classified
    on_max_rounds: "ask", // at max_rounds: ask (stop, call the user) | diagnose (watchdog first; goes on alone only on continue, refix, change-reviewer)
    max_rounds_hard: 4, // with on_max_rounds = "diagnose": past this only the user goes on (-F -F)
    auto_pr: "ask", // ask (PR only when the user asks) | draft | ready: the conductor pushes and opens the PR once the gate passes
    review: { rule: "other-vendor", second: "never", levels: ["heavy"], min_lines: 400, max_scarcity: 0.5, design: "off" },
    token_weights: { in: 1, cache_write: 1.25, cache_read: 0.1, out: 4 }, // relative quota cost by token type; agent tables override these values
    // Runtime guard of a child run (src/run-guard.ts); guard = false turns it all off, 0 turns one check off.
    // [soft, hard]: soft warns the conductor once, hard stops the run (reason=budget). [policy.budget.impl|review|<level>] override.
    budget: {
      turns: [400, 1000], tokens: [3_000_000, 10_000_000], context: [300_000, 600_000], // tokens = new: input + cache writes + output
      same_file_edits: 40, same_command: 8, same_error: 6, no_progress_turns: 150, // loops (reason=loop)
      scope_new_files: 6, // -R: files the follow-up names that the run never touched
    },
  },
  ui: { theme: "gunmetal", desktop_notify: true, board_hide_hours: 6, board_retention_hours: 24 }, // board_retention_hours: ended agent registry entries older than this leave the board and are eligible for `orq gc` · board_hide_hours: finished/dead agents older than this are folded in terminal output · theme: gunmetal | chrome | lcd | terminal · desktop_notify: desktop popup for failures (Linux, notify-send)
  // Where quota comes from, per agent: "builtin" | "none" | false | { command = "..." } (see src/quota.ts).
  // "claude" covers every account in claude-accounts.
  quota: { claude: "builtin", codex: "builtin", opencode: "builtin", antigravity: "builtin", copilot: "builtin" },
  // Issue ID in a branch/worktree name (orq gc, orq ci): case-insensitive regex, the named group "issue" (else group 1) is the ID.
  // The default finds <LETTERS>-<DIGITS> anywhere (feature/ABC-123, abc-123-fix); suffixes and legacy prefixes are ignored.
  git: { branch_prefix: "", issue_pattern: "(?<![a-z0-9])(?<issue>[a-z][a-z0-9]*-\\d+)(?![a-z0-9])" },
  gc: { retention_days: 60 }, // orq gc: an issue folder with no owner, worktree, live agent or activity this many days is archived
  repos: {}, // defined by the workspace
};

export class ConfigError extends Error {}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function merge(base: Obj, over: Obj): Obj {
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k] as Obj, v) : v;
  return out;
}

function expandAll(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(expandAll);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandAll(x)]));
  return typeof v === "string" ? expand(v) : v;
}

export function loadFile(path: string): Obj {
  const text = readFileSync(path, "utf8");
  try {
    return (path.endsWith(".json") ? JSON.parse(text) : parseToml(text)) as Obj;
  } catch (e) {
    throw new ConfigError(`orq config: error reading ${path}: ${(e as Error).message}`);
  }
}

/** A legacy `policy.review = "<rule>"` reads as `[policy.review] rule = "<rule>"`, so it merges with a table in another layer. */
export function legacyReview(layer: Obj): Obj {
  const p = layer.policy;
  return isObj(p) && typeof p.review === "string" ? { ...layer, policy: { ...p, review: { rule: p.review } } } : layer;
}

const firstFile = (...c: (string | undefined)[]) => c.find((f) => f && existsSync(f));

export function findWorkspace(start: string): { root?: string; file?: string } {
  for (let d = resolve(start); ; d = dirname(d)) {
    const file = firstFile(join(d, ".orq", "workspace.toml"), join(d, ".orq", "workspace.json"));
    if (file) return { root: d, file };
    if (dirname(d) === d) return {};
  }
}

export interface Loaded { cfg: Obj; files: string[] }

export function loadConfig(workspace?: string): Loaded {
  const user = firstFile(process.env.ORQ_CONFIG && expand(process.env.ORQ_CONFIG),
    join(configDir(), "config.toml"), join(configDir(), "config.json"));
  const ws = findWorkspace(workspace ?? process.cwd());
  let cfg = DEFAULTS;
  const files: string[] = [];
  for (const f of [user, ws.file]) {
    if (!f) continue;
    cfg = merge(cfg, legacyReview(loadFile(f)));
    files.push(f);
  }
  cfg = expandAll(cfg) as Obj;
  cfg._workspace = ws.root ?? null;
  return { cfg, files };
}

/** Value at a dotted path (a.b.c), or undefined. */
export function getPath(cfg: Obj, path: string): unknown {
  let v: unknown = cfg;
  for (const part of path.split(".")) {
    if (!isObj(v) || !(part in v)) return undefined;
    v = v[part];
  }
  return v;
}
