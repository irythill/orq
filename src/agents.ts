// AgentDef — how to run each agent, as command templates in the config. The five built-in agents below are defaults
// the user may override key by key in [agents.<name>]; any other CLI becomes usable by declaring `run` there.
//
//   [agents.acme]
//   run      = "acme exec [--model {model}] --prompt-file {prompt} {mode}"   # new session
//   resume   = "acme exec --resume {session} --prompt-file {prompt} {mode}"  # follow-up (-R)
//   readonly = "--sandbox read-only"       # {mode} in read-only runs (-r); appended to `run` when it has no {mode}
//   write    = "--sandbox workspace-write" # {mode} otherwise; false = the agent only runs read only
//   stdin    = true                        # the prompt goes on stdin (else use {prompt} or {prompt_text}); see promptOnStdin
//   format   = "text"                      # text (answer = stdout) | claude | codex | opencode | antigravity
//   session  = { from_log = "session: (\\S+)" }   # or "uuid": orq makes one and passes it as {session}
//   answer   = "stdout"                    # stdout | file (the agent writes {out} itself)
//   env      = { ACME_NO_MCP = "1" }
//   tui      = "acme --on-turn-end {hook_cmd} {prompt_text}"   # -T: the agent's own screen (new session)
//   tui_resume = "acme --resume {session} --on-turn-end {hook_cmd} {prompt_text}"   # -T -R with the screen closed
//   ok_exit  = [0, 1]                     # exit codes that still count as a verdict (a review tool exits 1 on findings)
//   filter   = "jq -r '.findings[] | ...'" # shell line: gets the answer on stdin, its stdout becomes the answer
//   no_review = "Nothing to review"       # regex: a match on the answer's first line (or a short answer, 200 chars) = nothing reviewed → status=fail
//   tui_busy = "esc to interrupt"         # -T on herdr: regex on the screen's last lines = still working, even while herdr shows it idle
//   list_models = "acme models"           # shell line listing the valid model ids (first word of each line): -m is checked against it
//   no_hook_grace = 90                    # -T on herdr: seconds quiet (idle, screen and worktree unchanged) before a missing hook is signalled
//   subagent_wait_min = 30                # -T claude: minutes a turn may stay pending on a background subagent before the runner signals anyway (0 = no limit)
//   commit   = false                      # the agent can't run git commit: orq commits a write run's changes for it
//   network  = false                      # the agent has no network: orq fetches origin before a write run (no fetch/pull/push for it)
//   net      = "--allow-network"          # how to give it network for one run (orq agent --net): goes in {net}, else at the end
//   base_commit = false                   # can't review `-b <commit>` (diffs against origin/<base> itself): pick skips it, agent falls back to the branch base (default: follows usesPrompt: true if the agent takes the prompt, false for a tool that ignores it)
//
// Templates: words split on spaces ('...' or "..." keep spaces). {name} or {name:default}; a [group] is dropped when
// any placeholder in it is empty, and repeated for a list placeholder ({gitroots}). Placeholders: prompt (file),
// prompt_text, prompt_hint, prefix (-o), out (answer file), dir (where the agent runs), repo (-d), base (-b), model, effort, session, gitdir,
// gitroots, gitroots_json, opencode_config, title, mode, net; in tui templates also the end-of-turn hook as hook_cmd (a
// shell line), hook_json (an argv array, Codex's notify) and hook_settings (Claude's --settings).
// The hook (`orq agent --turn <job> <turn_hook>`) reads the turn in the agent's own shape: claude (Stop hook JSON on
// stdin), codex (notify JSON as the last argument), opencode (<session id> <answer file> <outcome> [error], from orq's plugin) or text
// (the answer on stdin, the session id as an argument).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";
import { spawnSync } from "./spawn.js";
import type { Obj } from "./config.js";
import { configDir, stateDir } from "./paths.js";

export interface AgentDef {
  vendor?: string;
  run: string;
  resume?: string;
  readonly?: string;
  write?: string | false;
  stdin?: boolean;
  format?: string;
  session?: "uuid" | { from_log: string };
  answer?: "stdout" | "file";
  throwaway?: boolean; // read-only runs on a throwaway worktree copy of HEAD (agents whose read-only sandbox breaks tools)
  prompt_in_dir?: boolean; // prompt copied into the folder ({prompt_hint} says "read it"): keeps long prompts off argv
  accounts?: boolean; // -c <Claude account> sets CLAUDE_CONFIG_DIR
  env?: Record<string, string>;
  unset_env?: string[];
  mem_max?: string;
  tui?: string; // -T: the agent's own interactive screen; {mode} is only used where the template says so
  tui_resume?: string;
  turn_hook?: "claude" | "codex" | "opencode" | "text";
  ok_exit?: number[]; // exit codes that are a verdict, not a failure (default [0])
  filter?: string; // shell line run on the answer (stdin → stdout), e.g. a tool's JSON → [blocker]/[suggestion]
  commit?: boolean; // false = orq commits a write run's changes itself (default true)
  network?: boolean; // false = orq fetches origin before a write run; the agent rebases locally (default true)
  net?: string; // args that give a network = false agent network for one run (orq agent --net), in {net} or at the end
  base_commit?: boolean; // false = can't review a commit base (-b <sha>): orq pick skips it, orq agent uses the branch base (default: true if the agent takes the prompt, false for a tool that ignores it)
  no_review?: string; // regex: matched on the answer's first line (or all of a short one) = "nothing was reviewed" → status=fail, not a verdict
  tui_busy?: string; // regex on the last lines of a -T screen: the agent is still working (subagent, background task)
  no_hook_grace?: number; // seconds a -T screen stays quiet before a turn without its hook is signalled (default 90)
  subagent_wait_min?: number; // minutes a -T claude turn may stay pending on a background subagent before the runner signals anyway (default 30, fractions allowed, 0 = no limit)
  list_models?: string; // shell line listing the valid model ids (first word of each line): orq agent refuses a -m not in it
}

const PROMPT_PH = /\{prompt(_text|_hint)?\}/;

/** Is `tpl` a built-in's own `run` or `resume` that reads the prompt from stdin? It always gets it there, whatever the
 *  config's `stdin` says: that key is about the user's own templates. */
const builtinOnStdin = (tpl: string | undefined): boolean =>
  Object.values(BUILTIN_AGENTS).some((b) => b.stdin && (tpl === b.run || tpl === b.resume));

/** Does the agent's command take the prompt (stdin, a file in its folder or a {prompt*} placeholder)? A review tool like revtool does not. */
export const usesPrompt = (a: Pick<AgentDef, "run" | "stdin" | "prompt_in_dir">) =>
  Boolean(a.stdin || builtinOnStdin(a.run) || a.prompt_in_dir || PROMPT_PH.test(a.run ?? ""));

/**
 * Does a headless run of `name` with template `tpl` (its `run` or `resume`) get the prompt on stdin? The config merges
 * over the built-in key by key, so a user's `run` can sit next to a built-in `resume` and an inherited `stdin = true`:
 * the template in use decides, so the prompt arrives exactly once.
 */
export function promptOnStdin(cfg: Obj, name: string, tpl: string): boolean {
  const builtin = BUILTIN_AGENTS[name], user = ((cfg.agents ?? {}) as Record<string, Obj>)[name] ?? {};
  if (tpl.includes("{prompt_text}")) return false; // the whole text is already an argument
  if (builtinOnStdin(tpl)) return true;
  // Set by the user: kept, also next to {prompt} or {prompt_hint}, which only name a file.
  if (user.stdin !== undefined) return Boolean(user.stdin);
  return Boolean(builtin?.stdin) && !user.prompt_in_dir && !PROMPT_PH.test(tpl);
}

/** Can the agent review the delta from a commit (`-b <sha>`)? A tool that ignores the prompt diffs against origin/<base> itself, so by default it can't. */
export const baseCommit = (def: Pick<AgentDef, "base_commit" | "run" | "stdin" | "prompt_in_dir">) => def.base_commit ?? usesPrompt(def);

/** Does `base` name a commit rather than a branch (no origin/<base>, but it resolves)? A fix round's round-<n>.sha does. */
export function isCommitBase(repo: string, base: string): boolean {
  const has = (ref: string) => spawnSync("git", ["-C", repo, "rev-parse", "--verify", "-q", `${ref}^{commit}`]).status === 0;
  return !has(`origin/${base}`) && has(base);
}

/** What orq does for a write run in a git repo that the agent itself can't: commit its changes, fetch origin. */
export const stepIns = (def: Pick<AgentDef, "commit" | "network">, ro: boolean, inGit: boolean, net = false) =>
  ({ commit: !ro && inGit && def.commit === false, fetch: !ro && inGit && def.network === false && !net });

/** Can the agent reach the network in a run (orq agent --net)? It has it by default, or `net` says how to turn it on. */
export const canNet = (def: Pick<AgentDef, "network" | "net">) => def.network !== false || Boolean(def.net?.trim());

/** The note added to the prompt so the agent doesn't try what orq does for it. */
export function stepInNote(s: { commit: boolean; fetch: boolean }): string {
  const l: string[] = [];
  if (s.fetch) l.push("- You have no network access. orq already ran `git fetch origin`, so the origin/* refs are fresh: rebase or diff against them locally. Don't run git fetch, pull or push.");
  if (s.commit) l.push("- You can't run `git commit`. Leave your changes in the working tree; orq commits them after you finish. Start your final answer with a one-line commit message in the form `Commit: <message>`.");
  return l.length ? `\n\n## Environment (from orq)\n${l.join("\n")}\n` : "";
}

/** Extra guidance folded into a review run's prompt, steering a vendor's CLI away from habits that break cross-vendor
 * review: copilot can run `git diff` itself and might check the working tree instead of trusting the attached diff;
 * agy's headless terminal commands are denied outright on Windows (no allowlist glob covers cmd.exe), so there it
 * should not even try them. */
export function reviewVendorNote(agent: string, platform = process.platform): string {
  const l: string[] = [];
  if (agent === "copilot")
    l.push("- You are reviewing the commits attached below as a diff (`git diff origin/<base>...HEAD`), not the working tree: there is nothing uncommitted to find by running your own `git diff`.");
  if (agent === "antigravity" && platform === "win32")
    l.push("- Don't use your terminal/command tool here: on Windows every command is denied automatically (headless, nobody to approve). Review with your file-reading tools (view_file, grep_search, list_dir) and the attached diff only.");
  return l.length ? `\n\n## Review notes (from orq)\n${l.join("\n")}\n` : "";
}

/** The commit message an agent proposed (`Commit: ...` line in its answer), else the fallback. */
export const commitMessage = (answer: string, fallback: string) =>
  /^\W*commit:\s*`?([^`\n]+?)`?\s*$/im.exec(answer)?.[1]?.trim() || fallback;

/** Read only runs of a `throwaway` agent get a worktree copy of HEAD, but only where there is a git repo to copy. */
export const useThrowaway = (def: Pick<AgentDef, "throwaway">, ro: boolean, resume: boolean, inGit: boolean) =>
  Boolean(def.throwaway && ro && !resume && inGit);

/** Screen read-only Claude avoids plan approval by disabling every tool that can mutate files or run shell commands. */
export function modeFor(ro: boolean, screen: boolean, agent: string, readonlyMode: string, writeMode: string): string {
  return ro && screen && agent === "claude" ? "--permission-mode dontAsk --disallowedTools Edit Write NotebookEdit Bash" : ro ? readonlyMode : writeMode;
}

// ChatGPT apps are account connectors (mail, drive...): outside what a child may reach, like a disabled MCP server.
const CODEX_MCP = "{codex_mcp} --disable apps";
/**
 * Claude built-in tools that publish or act outside the machine; --strict-mcp-config does not cover them, since they
 * are not MCP servers. A child once published an internal doc to claude.ai with Artifact.
 */
const CLAUDE_OUTBOUND = "--disallowedTools Artifact ArtifactComments ArtifactData ArtifactCheck DesignSync SendToProject " +
  "SendToProjectContext RemoteTrigger PushNotification CronCreate CronDelete CronList SendMessage";
const CLAUDE = `claude -p --strict-mcp-config ${CLAUDE_OUTBOUND} --output-format stream-json --verbose [--model {model}] --effort {effort:low}`;
const CLAUDE_TUI = `claude --strict-mcp-config ${CLAUDE_OUTBOUND} [--model {model}] --effort {effort:low}`;
const OPENCODE ="opencode run --standalone --format json [-m {model}]"; // v2: effort goes in the model, "provider/model#variant"
const AGY = "agy --output-format stream-json --sandbox [--model {model}] [--effort {effort}]";
const COPILOT = "-s -C {dir} --disable-builtin-mcps {copilot_mcp} --allow-tool 'shell(git diff:*)' " +
  "--allow-tool 'shell(git log:*)' --allow-tool 'shell(git show:*)' --deny-tool write [--model {model}] " +
  "[--reasoning-effort {effort}]";

function configObject(path: string | undefined, toml = false): Obj {
  if (!path) return {};
  try {
    const text = readFileSync(path, "utf8");
    const value = toml ? parseToml(text) : JSON.parse(path.endsWith(".jsonc") ? stripJsonComments(text) : text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
  } catch { return {}; }
}

function stripJsonComments(text: string): string {
  let out = "", quote = false, escape = false, line = false, block = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (line) { if (c === "\n") { line = false; out += c; } continue; }
    if (block) { if (c === "*" && next === "/") { block = false; i++; } else if (c === "\n") out += c; continue; }
    if (quote) { out += c; if (escape) escape = false; else if (c === "\\") escape = true; else if (c === '"') quote = false; continue; }
    if (c === '"') { quote = true; out += c; continue; }
    if (c === "/" && next === "/") { line = true; i++; continue; }
    if (c === "/" && next === "*") { block = true; i++; continue; }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function firstConfig(paths: string[], toml = false): Obj {
  for (const path of paths) if (existsSync(path)) return configObject(path, toml);
  return {};
}

function serverMap(value: unknown): Obj {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
}

/** Server names configured for each native CLI, with unreadable or absent files treated as no servers. */
export function childMcpConfigs(env: NodeJS.ProcessEnv = process.env, home = homedir()): { codex: Obj; opencode: Obj; copilot: Obj } {
  const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
  const codexPath = join(env.CODEX_HOME || join(home, ".codex"), "config.toml");
  const opencodePaths = env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : [join(xdg, "opencode", "opencode.json"), join(xdg, "opencode", "opencode.jsonc"), join(home, ".opencode", "opencode.json")];
  const copilotPaths = [join(home, ".copilot", "mcp-config.json"), join(xdg, "github-copilot", "mcp-config.json")];
  let opencodeEnv: Obj = {};
  try {
    const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    opencodeEnv = serverMap(parsed.mcp);
  } catch { /* malformed inline config does not prevent a child from starting */ }
  return {
    codex: serverMap(configObject(codexPath, true).mcp_servers),
    opencode: { ...serverMap(firstConfig(opencodePaths).mcp), ...opencodeEnv },
    copilot: serverMap((firstConfig(copilotPaths).mcpServers ?? firstConfig(copilotPaths).servers)),
  };
}

function allowedServers(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : []);
}

function tomlKey(key: string): string { return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key); }

/** CLI-specific overrides that keep only explicitly opted-in MCP servers available to a child. */
export function childMcpOverrides(agent: string, cfg: Obj, configs = childMcpConfigs()): { codex: string[]; copilot: string[]; opencode: Obj } {
  const allow = allowedServers((cfg.policy as Obj | undefined)?.child_mcp);
  const codex: string[] = [], copilot: string[] = [], opencode: Obj = {};
  if (agent === "codex") for (const name of Object.keys(configs.codex))
    codex.push("-c", `mcp_servers.${tomlKey(name)}.enabled=${allow.has(name) ? "true" : "false"}`);
  if (agent === "copilot") for (const name of Object.keys(configs.copilot))
    if (!allow.has(name)) copilot.push("--disable-mcp-server", name);
  if (agent === "opencode") for (const [name, server] of Object.entries(configs.opencode))
    opencode[name] = allow.has(name) ? { ...serverMap(server), enabled: true } : { type: "local", command: ["true"], enabled: false };
  return { codex, copilot, opencode };
}

/** What herdr-agent did per agent, as templates. */
export const BUILTIN_AGENTS: Record<string, AgentDef> = {
  claude: {
    // stream-json shows live progress; a fixed --session-id lets the follow-up --resume. No MCP; the child must not
    // report state on the conductor's herdr pane.
    run: `${CLAUDE} --session-id {session} {mode}`, resume: `${CLAUDE} --resume {session} {mode}`,
    readonly: "--permission-mode plan", write: "--permission-mode auto --add-dir {gitdir}",
    stdin: true, format: "claude", session: "uuid", accounts: true, unset_env: ["HERDR_PANE_ID"],
    tui: `${CLAUDE_TUI} --session-id {session} {mode} --settings {hook_settings} {prompt_text}`,
    tui_resume: `${CLAUDE_TUI} --resume {session} {mode} --settings {hook_settings} {prompt_text}`, turn_hook: "claude",
    // herdr shows Claude idle while a subagent or a background task runs; its status line still counts them.
    tui_busy: "esc to interrupt|\\b\\d+ (?:local )?(?:agents?|background tasks?|shells?)\\b",
  },
  codex: {
    // Codex treats any .git inside a writable root as read only: the folders a commit needs are granted one by one.
    // Read only: its read-only sandbox doesn't even let jest write its cache, so it runs on a throwaway worktree.
    run: `codex exec [-m {model}] -c model_reasoning_effort={effort:low} -s workspace-write {net} -C {dir} ` +
      `--skip-git-repo-check {mode} ${CODEX_MCP} -o {out} -`,
    resume: `codex exec resume {session} -c model_reasoning_effort={effort:low} {net} ` +
      `-c sandbox_workspace_write.writable_roots={gitroots_json} ${CODEX_MCP} -o {out} -`,
    readonly: "", write: "[--add-dir {gitroots}]", stdin: true, format: "codex", answer: "file", throwaway: true, network: false,
    // Its sandbox blocks the network (HTTP, VPN); --net lifts only that, the file sandbox stays.
    net: "-c sandbox_workspace_write.network_access=true",
    // The screen: no approvals (nobody to approve), the same sandbox as exec; notify = end of turn.
    tui: `codex [-m {model}] -c model_reasoning_effort={effort:low} -s workspace-write {net} -a never -C {dir} {mode} ` +
      `${CODEX_MCP} -c notify={hook_json} {prompt_text}`,
    tui_resume: `codex resume {session} -c model_reasoning_effort={effort:low} -s workspace-write {net} -a never ` +
      `-c sandbox_workspace_write.writable_roots={gitroots_json} ${CODEX_MCP} -c notify={hook_json} {prompt_text}`,
    turn_hook: "codex",
  },
  opencode: {
    // Permissions and MCPs off via OPENCODE_CONFIG_CONTENT. Headless has nobody to approve, so write = --auto (only
    // ever in a worktree) and read only = throwaway worktree with the edit tool denied. Each run gets its own database
    // next to the prefix: runs sharing the default one fail mid-run with "database is locked".
    // With no message argument, `opencode run` takes stdin as the message (with one, it appends stdin to it).
    run: `${OPENCODE} {mode}`, resume: `${OPENCODE} -s {session} {mode}`, readonly: "", write: "--auto",
    stdin: true, format: "opencode", throwaway: true, env: { OPENCODE_CONFIG_CONTENT: "{opencode_config}", OPENCODE_DB: "{prefix}.opencode.db" },
    // The screen: no --auto ("ask" shows up for you); the model and orq's end-of-turn plugin go in the config.
    tui: "opencode --standalone --prompt {prompt_text} {dir}", tui_resume: "opencode --standalone -s {session} --prompt {prompt_text} {dir}",
    turn_hook: "opencode",
  },
  antigravity: {
    // --sandbox + accept-edits (no skip-permissions); headless denies commands outside agy's allowlist (see agy-impl.json);
    // a run that only had commands denied still counts when the worktree changed (see the antigravity format). The prompt goes in a file in its folder (excluded from git) and -p only says "read it".
    run: `${AGY} {mode} -p {prompt_hint}`, resume: `${AGY} --conversation {session} {mode} -p {prompt_hint}`,
    readonly: "--mode plan", write: "--mode accept-edits --add-dir {gitdir}",
    format: "antigravity", throwaway: true, prompt_in_dir: true, commit: false, list_models: "agy models",
  },
  copilot: {
    // Second opinion, always read only: git reads allowed, anything else denied without asking (headless).
    // The prompt is piped, with no -p: next to -p, stdin is only extra context, and -p's text is one argument, which
    // Windows caps at ~8 KB (a copilot.cmd shim, through cmd.exe) or ~32 KB (copilot.exe).
    run: `copilot --session-id={session} ${COPILOT}`, resume: `copilot --resume={session} ${COPILOT}`,
    readonly: "", write: false, stdin: true, session: "uuid",
  },
};
export const ALIASES: Record<string, string> = { agy: "antigravity" };

/** The user-facing label for an agent; agent IDs remain the identity used by the rest of the system. */
export function agentDisplayName(cfg: Obj, name: string): string {
  const value = (((cfg.agents ?? {}) as Record<string, Obj>)[name] ?? {}).display_name;
  return typeof value === "string" && value.trim() ? value.trim() : name;
}

/** The definition of `name`: built-in defaults, then [agents.<name>] from the config. */
export function agentDef(cfg: Obj, name: string): AgentDef {
  const user = ((cfg.agents ?? {}) as Record<string, Obj>)[name] ?? {};
  const def = { ...(BUILTIN_AGENTS[name] ?? {}), ...user } as AgentDef;
  if (typeof def.run !== "string")
    throw new Error(`unknown agent: ${name} (built in: ${Object.keys(BUILTIN_AGENTS).join(", ")}; others need agents.${name}.run in the config)`);
  return def;
}

/** Is `bin` on PATH? (PATHEXT on Windows: claude.cmd, codex.exe…) A path (with a slash) must exist itself. */
export function onPath(bin: string): boolean {
  if (/[\\/]/.test(bin)) return existsSync(bin);
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  return (process.env.PATH ?? "").split(delimiter).some((d) => d && exts.some((e) => existsSync(join(d, bin + e))));
}

/** Why `name` can't start here (its CLI doesn't resolve on the PATH the child inherits), or undefined when it can. */
export function missingBinary(cfg: Obj, name: string): string | undefined {
  let bin: string | undefined;
  try { bin = tokenize(agentDef(cfg, name).run)[0]?.text; } catch { return undefined; }
  if (!bin || onPath(bin)) return undefined;
  return `\`${bin}\` not found on PATH (installed for another Node version? reinstall it)`;
}

export type Vars = Record<string, string | string[] | undefined>;
interface Word { text: string; group: number }

/** Split a template into words, remembering which [group] each belongs to. */
export function tokenize(t: string): Word[] {
  const out: Word[] = [];
  let cur = "", q = "", has = false, g = -1, gid = 0, close = false;
  const push = () => {
    if (has) out.push({ text: cur, group: g });
    if (close) { g = -1; close = false; }
    cur = ""; has = false;
  };
  for (const c of t) {
    if (q) { if (c === q) q = ""; else cur += c; continue; }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (/\s/.test(c)) { push(); continue; }
    if (c === "[" && !has && g < 0) { g = gid++; continue; }
    if (c === "]" && g >= 0) { close = true; push(); continue; }
    cur += c; has = true;
  }
  push();
  return out;
}

const PH = /\{(\w+)(?::([^}]*))?\}/g;

function expandWords(ws: string[], vars: Vars, optional: boolean): string[] {
  const names = ws.flatMap((w) => [...w.matchAll(PH)].map((x) => x[1]));
  for (const n of names) if (!(n in vars)) throw new Error(`unknown placeholder {${n}}`);
  const list = optional ? names.find((n) => Array.isArray(vars[n])) : undefined;
  if (list) return (vars[list] as string[]).flatMap((v) => expandWords(ws, { ...vars, [list]: v }, true));
  const out: string[] = [];
  for (const w of ws) {
    const whole = /^\{(\w+)(?::([^}]*))?\}$/.exec(w);
    const wv = whole ? vars[whole[1]] : undefined;
    if (Array.isArray(wv)) { out.push(...wv); continue; }
    let empty = false;
    const s = w.replace(PH, (_, n: string, d?: string) => {
      const v = vars[n], x = (Array.isArray(v) ? v.join(" ") : v) || d || "";
      if (!x) empty = true;
      return x;
    });
    if (empty && optional) return [];
    if (!(whole && !s)) out.push(s);
  }
  return out;
}

/** Template → argv. */
export function expandTemplate(t: string, vars: Vars): string[] {
  vars = { codex_mcp: [], copilot_mcp: [], ...vars };
  const words = tokenize(t), out: string[] = [];
  for (let i = 0; i < words.length;) {
    const g = words[i].group;
    let j = i + 1;
    if (g >= 0) while (j < words.length && words[j].group === g) j++;
    const got = expandWords(words.slice(i, j).map((w) => w.text), vars, g >= 0);
    // `--flag {placeholder}` with the placeholder empty: drop the flag too, or it would swallow the next argument.
    const ph = g < 0 ? /^\{(\w+)(?::[^}]*)?\}$/.exec(words[i].text) : null, prev = words[i - 1];
    if (!got.length && ph && !Array.isArray(vars[ph[1]]) && prev && prev.group < 0 && /^-[^\s{]/.test(prev.text)
        && out[out.length - 1] === prev.text) out.pop();
    else out.push(...got);
    i = j;
  }
  return out;
}

/** Placeholders inside a single string (env values): no splitting. */
export const expandString = (s: string, vars: Vars) =>
  s.replace(PH, (_, n: string, d?: string) => { const v = vars[n]; return (Array.isArray(v) ? v.join(" ") : v) || d || ""; });

// Output formats: what to show live from each line of output, and how to read the answer and session at the end.
export interface Format {
  show(line: string): string | undefined;
  finish(log: string, stdout: string): { answer?: string; session?: string; rc?: number; denied?: string[];
    /** The run ended because the model's quota is gone: `secs` until it resets, when the agent said. */
    exhausted?: { secs?: number; message: string } };
  /** True when the agent has finished but may not exit (OpenCode): the runner stops it after a quiet period. */
  idle?(last: string): boolean;
}
const json = (l: string): Obj | undefined => { try { const v = JSON.parse(l); return v && typeof v === "object" ? v : undefined; } catch { return undefined; } };
const jsonLines = (log: string) => log.split(/\r?\n/).filter((l) => l.startsWith("{")).map(json).filter((x): x is Obj => !!x);
const lastOf = <T>(xs: T[]) => xs.length ? xs[xs.length - 1] : undefined;
type J = any; // parsed agent output: shapes vary by version

export const FORMATS: Record<string, Format> = {
  text: { show: (l) => `${l}\n`, finish: (_log, stdout) => ({ answer: stdout }) },
  codex: { show: (l) => `${l}\n`, finish: (log) => ({ session: /session id:?\s*(\S+)/.exec(log)?.[1] }) },
  claude: {
    show(l) {
      const j = json(l) as J;
      if (j?.type !== "assistant") return undefined;
      const parts = ((j.message?.content ?? []) as J[]).map((c) => c.type === "text" ? c.text : c.type === "tool_use" ? `· ${c.name}` : undefined)
        .filter((x) => x !== undefined);
      return parts.length ? parts.join("\n") + "\n" : undefined;
    },
    finish(log) {
      const js = jsonLines(log) as J[];
      const answer = lastOf(js.filter((j) => j.type === "result").map((j) => String(j.result ?? ""))) ?? "";
      const report = lastOf(js.flatMap((j) => (j.type === "assistant" ? (j.message?.content ?? []) : [])
        .filter((c: J) => c?.type === "tool_use" && c.name === "ReportFindings")));
      const findings = Array.isArray(report?.input?.findings) ? report.input.findings : [];
      const rendered = findings.map((f: J, i: number) => {
        const severity = f?.severity === "important" ? "blocker" : "suggestion";
        const target = `${String(f?.file ?? "")}${f?.line == null ? "" : `:${f.line}`}`;
        const failure = typeof f?.failure_scenario === "string" && f.failure_scenario ? ` Failure: ${f.failure_scenario}` : "";
        return `${i + 1}. [${severity}] ${target} — ${String(f?.summary ?? "")}${failure}`;
      }).join("\n");
      return { answer: rendered ? `${rendered}\n\n${answer}` : answer };
    },
  },
  opencode: {
    show(l) {
      const j = json(l) as J;
      return j?.type === "text" ? `${j.part?.text ?? ""}\n` : j?.type === "tool_use" ? `· ${j.part?.tool ?? "tool"}\n` : undefined;
    },
    finish(log) {
      const js = jsonLines(log) as J[];
      return { session: lastOf(js.filter((j) => j.sessionID).map((j) => String(j.sessionID))),
        answer: lastOf(js.filter((j) => j.type === "text").map((j) => String(j.part?.text ?? ""))) ?? "" };
    },
    idle: (last) => { const j = json(last) as J; return j?.type === "step_finish" && j.part?.reason === "stop"; },
  },
  antigravity: {
    show(l) {
      const j = json(l) as J, s = j?.event === "step_update" ? j.step_update : undefined;
      if (!s) return undefined;
      if (s.step_type === "agent_response") return s.text_delta || undefined;
      return s.step_type === "tool" && s.state === "DONE" ? "\n· tool\n" : undefined;
    },
    finish(log) {
      const evs = jsonLines(log) as J[];
      const res = evs.filter((j) => j.event === "result").map((j) => j.result ?? {});
      let answer = lastOf(res.map((r) => String(r.response ?? ""))) ?? "";
      const errs = log.split(/\r?\n/).filter((l) => l.startsWith("jetski: "));
      // Denied commands: ERROR steps with the command line, plus denied_actions on the result.
      const denied: string[] = [];
      let text = "", textId: unknown, lastCmd = "", sawResult = false; // lastCmd: last CommandLine streamed before the result
      const hinted = res.some((r) => Array.isArray(r.denied_actions) && r.denied_actions.length) || errs.some((l) => /permission/.test(l));
      for (const e of evs) {
        if (e.event === "result") sawResult = true;
        const s = e.event === "step_update" ? e.step_update : undefined;
        if (!s) continue;
        const seen = (s.tool_info ?? e.tool_info)?.parameters?.CommandLine;
        if (!sawResult && typeof seen === "string" && seen.trim()) lastCmd = seen.trim();
        if (s.step_type === "agent_response") {
          const id = s.step_id ?? s.step_index ?? s.id;
          if (id !== textId) { textId = id; if (s.text_delta) text = ""; }
          text += String(s.text_delta ?? "");
        }
        if (s.state === "ERROR") {
          const ti = s.tool_info ?? e.tool_info, cmd = ti?.parameters?.CommandLine, msg = String(s.error?.message ?? "");
          if (/permission check failed|not allowed|denied/i.test(msg) || (cmd && !msg && hinted)) {
            const d = `${cmd ? `\`${cmd}\`` : "(command)"}${msg ? ` — ${msg}` : ""}`;
            if (!denied.includes(d)) denied.push(d);
          }
        }
      }
      const acts = res.flatMap((r) => (Array.isArray(r.denied_actions) ? r.denied_actions : []));
      const wasDenied = denied.length > 0 || acts.length > 0 || errs.some((l) => /permission/.test(l));
      // denied_actions only says "RunCommand": the command is the last one the stream showed before the result.
      if (!denied.length && lastCmd && acts.length && acts.every((a: Obj) => a.display_name === "RunCommand")) denied.push(`denied: ${lastCmd}`);
      if (wasDenied && !answer.trim()) answer = text.trim();
      if (wasDenied) {
        answer += `${answer ? "\n\n" : ""}## Denied commands\n` +
          `agy denied commands outside its allowlist (headless, nobody to approve). Retry with a different command, or add a glob rule such as command(/usr/bin/*) to agy's allowlist (${join(configDir(), "agy-impl.json")}, see examples/agy-impl.json) -- usually that is the fix.\n` +
          (denied.length ? denied.map((d) => `- ${d}`).join("\n") : acts.map((a: Obj) => `- ${a.action ?? "command"} (${a.display_name ?? "?"})`).join("\n")) + "\n";
      }
      if (errs.length) answer += (answer ? "\n" : "") + errs.join("\n") + "\n";
      const exhausted = agyExhausted(log, res);
      return { exhausted, session: lastOf(res.map((r) => r.conversation_id).filter(Boolean)), answer, rc: errs.length || wasDenied ? 3 : undefined,
        denied: wasDenied ? (denied.length ? denied : ["(command)"]) : undefined };
    },
  },
};

/** "Resets in 123h12m32s" → seconds (undefined without such a duration). */
export function parseResetIn(text: string): number | undefined {
  const r = /Resets in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(text);
  if (!r || !(r[1] || r[2] || r[3])) return undefined;
  return Number(r[1] ?? 0) * 3600 + Number(r[2] ?? 0) * 60 + Number(r[3] ?? 0);
}

/** agy's quota failure (RESOURCE_EXHAUSTED / "quota reached"), from the result's error or the AGY_ERROR line. */
function agyExhausted(log: string, res: Obj[]): { secs?: number; message: string } | undefined {
  const msgs = res.filter((r) => r.status === "ERROR" || r.error).map((r) => String(r.error ?? ""));
  for (const l of log.split(/\r?\n/)) {
    if (!l.startsWith("AGY_ERROR:")) continue;
    const j = json(l.slice(10).trim());
    if (j) msgs.push(`${j.status ?? ""} ${j.short_error ?? ""}`);
  }
  const text = msgs.find((t) => /RESOURCE_EXHAUSTED|quota reached/i.test(t));
  if (!text) return undefined;
  return { secs: parseResetIn(text), message: text.replace(/^.*?(?:\(code 429\):\s*)/, "").trim() };
}

/** The model in an agent's argv (-m / --model / --model=x), without the provider prefix. */
export function argvModel(a: string[]): string | undefined {
  const i = a.findIndex((x) => x === "-m" || x === "--model");
  const v = i >= 0 ? a[i + 1] : a.find((x) => x.startsWith("--model="))?.slice(8);
  return v?.split("/").pop();
}

/** How long a listing of an agent's models is reused before asking the agent again. */
const MODELS_TTL_MS = 60 * 60_000;

/** The model ids an agent's `list_models` command lists (first word of each line), cached for an hour; `fresh` skips the
 *  cache. Undefined when the agent has no such command or it fails: the model is then not checked. */
export function listModels(name: string, def: Pick<AgentDef, "list_models">, fresh = false): string[] | undefined {
  if (typeof def.list_models !== "string" || !def.list_models.trim()) return undefined;
  const f = join(stateDir(), "models", `${name}.txt`);
  try {
    if (!fresh && Date.now() - statSync(f).mtimeMs < MODELS_TTL_MS) return readFileSync(f, "utf8").split("\n").filter(Boolean);
  } catch { /* not cached */ }
  const r = spawnSync("sh", ["-c", def.list_models], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) return undefined;
  const ids = r.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)[0]).filter((x) => x && /^[\w.\/:#@-]+$/.test(x) && /[a-z]/i.test(x));
  if (!ids.length) return undefined;
  try { mkdirSync(join(stateDir(), "models"), { recursive: true }); writeFileSync(f, `${ids.join("\n")}\n`); } catch { /* best effort */ }
  return ids;
}

/** Why `model` can't be used with this agent (not in its `list_models` listing, checked again uncached before refusing),
 *  or undefined when it can or there is nothing to check against. */
export function unknownModel(name: string, def: Pick<AgentDef, "list_models">, model: string): string | undefined {
  if (!model || model === "auto") return undefined;
  let ids = listModels(name, def);
  if (!ids || ids.includes(model)) return undefined;
  ids = listModels(name, def, true); // the agent may have been updated since the cached listing
  if (!ids || ids.includes(model)) return undefined;
  return `${name} has no model ${model} (from \`${def.list_models}\`): ${ids.join(", ")}. Update the model in [agents.${name}.models.*] or pass another -m. Nothing started.`;
}
