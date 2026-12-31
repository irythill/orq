// orq conductor — opens the configured agent in the current terminal, with the workspace's conductor
// instructions, the chosen account and model (port of setup/herdr-conductor, for any terminal and OS).
//   orq conductor [agent] [account|-] [model] [-r <session>]
// Workspace: the current folder if it has .orquestra-conductor.md, else $CONDUCTOR_WS. $CONDUCTOR_FILE overrides the
// instructions file. The session is named conductor-<workspace folder>:<herdr label or ORQ_CONDUCTOR_ID> (see sessionName).
// Outside herdr and without ORQ_CONDUCTOR_ID, the session gets an id of its own (conductorEnv in src/conductor-id.ts).
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "../spawn.js";
import { claudeAccounts } from "../accounts.js";
import { seedClaudeTrust } from "../claude-trust.js";
import { ALIASES, expandTemplate, expandString, onPath } from "../agents.js";
import { conductorEnv, withOwnProc } from "../conductor-id.js";
import { getPath, loadConfig, type Obj } from "../config.js";
import { acquire, release } from "../lock.js";
import { expand, stateDir, configDir } from "../paths.js";
import { runCapped } from "../process.js";
import { conductorIdentity, duplicateHolder, nameOf, registerConductor, renewRegistrationAt, sessionName } from "./claim.js";
import { instructions } from "./instructions.js";

const field = (t: string, k: string) => new RegExp(`${k}=(\\S+)`).exec(t)?.[1] ?? "";
const RENEW_INTERVAL_MS = 5 * 60_000;

export const USAGE = `orq conductor [agent] [account|-] [model] [-r <session>]   open the configured conductor here
  defaults: roles.conductor.agent/account/model; without config: claude
  legacy: orq conductor <Claude account|-> [model]; -r resumes that conversation
  --agent <name> disambiguates an agent from a Claude account with the same name
  templates: agents.<agent>.conductor.run/resume/models/accounts/env`;

export const MODELS: Record<string, string> = {
  sonnet: "claude-sonnet-5",
  opus: "claude-opus-5-5",
  haiku: "claude-haiku-4-5-20251001",
};

export const modelId = (alias: string): string => MODELS[alias] ?? alias;

export interface Args { agent?: string; account: string; model: string; resume: string; help: boolean; error?: string }

export interface ConductorDef {
  run: string;
  resume?: string;
  models?: Record<string, string>;
  accounts?: Record<string, Record<string, string>>;
  env?: Record<string, string>;
}

/** Interactive launch templates retain the conductor's MCPs and normal permission prompts. */
export const CONDUCTORS: Record<string, ConductorDef> = {
  claude: {
    run: "claude -n {name} [--model {model}] --append-system-prompt-file {instructions}",
    resume: "claude --resume {session} -n {name} [--model {model}] --append-system-prompt-file {instructions}",
    models: MODELS,
  },
  codex: { run: "codex [-m {model}] -s workspace-write -c sandbox_workspace_write.network_access=true [--add-dir {writable_dirs}] -C {dir} {prompt_text}",
    resume: "codex resume {session} [-m {model}] -s workspace-write -c sandbox_workspace_write.network_access=true [--add-dir {writable_dirs}] -C {dir} {prompt_text}" },
  opencode: { run: "opencode [-m {model}] --prompt {prompt_text} {dir}",
    resume: "opencode -s {session} [-m {model}] --prompt {prompt_text} {dir}" },
  copilot: { run: "copilot -C {dir} [--model {model}] -i {prompt_text}",
    resume: "copilot -C {dir} --resume={session} [--model {model}] -i {prompt_text}" },
  antigravity: { run: "agy [--model {model}] -i {prompt_text}",
    resume: "agy --conversation {session} [--model {model}] -i {prompt_text}" },
};

/** Optional agent, then [account|-] [model] [-r|--resume <id>]; old Claude positionals still parse. */
export function parseArgs(argv: string[], names = Object.keys(CONDUCTORS), accounts: string[] = []): Args {
  const out: Args = { account: "", model: "", resume: "", help: false };
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) { out.error = USAGE; return out; }
      out.agent = ALIASES[v] ?? v;
    } else if (a === "-r" || a === "--resume") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) { out.error = "give the session id"; return out; }
      out.resume = v;
    } else if (a === "-h" || a === "--help") out.help = true;
    else pos.push(a);
  }
  if (!out.agent && pos.length === 2 && pos[1] !== "-" && accounts.includes(pos[0])) {
    out.agent = "claude";
  } else if (!out.agent && pos.length && names.includes(ALIASES[pos[0]] ?? pos[0])) {
    const agent = pos.shift()!;
    out.agent = ALIASES[agent] ?? agent;
  }
  [out.account = "", out.model = ""] = pos;
  if (pos.length > 2) out.error = USAGE;
  return out;
}

/** Resolve a conductor without reusing worker templates (which disable MCPs and permissions). */
export function launch(cfg: Obj, a: Args, ws: string, file: string, name = "") {
  const agent = a.agent ?? String(getPath(cfg, "roles.conductor.agent") ?? "claude");
  const user = (getPath(cfg, `agents.${agent}.conductor`) ?? {}) as Partial<ConductorDef>;
  const base = CONDUCTORS[agent];
  const def = { ...base, ...user, models: { ...base?.models, ...user.models } };
  const template = a.resume ? def.resume : def.run;
  if (!template) throw new Error(`orq conductor: ${agent} needs agents.${agent}.conductor.${a.resume ? "resume" : "run"}`);
  const same = !a.agent || a.agent === getPath(cfg, "roles.conductor.agent");
  const account = a.account || (same ? String(getPath(cfg, "roles.conductor.account") ?? "") : "");
  const model = a.model || (same ? String(getPath(cfg, "roles.conductor.model") ?? "") : "");
  const vars: Record<string, string | string[]> = { dir: ws, instructions: file, name: sessionName(ws, name), session: a.resume,
    account: account === "-" ? "" : account, model: def.models[model] ?? model,
    writable_dirs: agent === "codex" ? codexWritableDirs(cfg, ws) : [],
    prompt_text: `Read ${JSON.stringify(file)} for your conductor instructions and follow the issue, triage, status and setup entry points there. Read ORQ.md for the workspace map; in an older workspace without ORQ.md, read CLAUDE.md.` };
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(def.env ?? {})) env[k] = expandString(v, vars);
  if (account && account !== "-") {
    const custom = def.accounts?.[account];
    if (custom) Object.assign(env, custom);
    else if (agent === "claude") {
      const accounts = claudeAccounts(), found = accounts.find((x) => x.name === account);
      if (!found) throw new Error(`account '${account}' does not exist. Accounts: ${accounts.map((x) => `${x.name} ${x.dir}`).join(", ")}`);
      env.CLAUDE_CONFIG_DIR = found.dir;
    } else throw new Error(`orq conductor: account '${account}' needs agents.${agent}.conductor.accounts.${account}`);
  }
  env.ORQ_CONDUCTOR_AGENT = agent;
  env.ORQ_CONDUCTOR_ACCOUNT = account && account !== "-" ? account : "default";
  return { agent, argv: expandTemplate(template, vars), env };
}

/** Writable state and Git metadata needed by Codex while it conducts a workspace. */
function codexWritableDirs(cfg: Obj, ws: string): string[] {
  mkdirSync(stateDir(), { recursive: true });
  mkdirSync(configDir(), { recursive: true });
  const roots = new Set([stateDir(), configDir(), ...(process.env.ORQ_CONFIG ? [dirname(resolve(expand(process.env.ORQ_CONFIG)))] : [])]);
  const repos = getPath(cfg, "repos") as Obj | undefined;
  const dirs = new Set([ws, ...Object.keys(repos ?? {}).map((repo) => resolve(ws, repo))]);
  for (const dir of dirs) {
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return result.status === 0 ? result.stdout.trim() : "";
    };
    const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
    const worktree = git("rev-parse", "--absolute-git-dir");
    if (!common || !worktree) continue;
    // The whole common dir: `git worktree add` writes <common>/worktrees and lock files at its top (packed-refs.lock).
    roots.add(resolve(worktree)); roots.add(resolve(common));
  }
  return [...roots];
}

/** The workspace folder: cwd when it holds .orquestra-conductor.md, else $CONDUCTOR_WS (resolved); undefined if neither. */
export function findWorkspace(cwd: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean = existsSync): string | undefined {
  if (exists(join(cwd, ".orquestra-conductor.md"))) return cwd;
  return env.CONDUCTOR_WS ? resolve(cwd, env.CONDUCTOR_WS) : undefined;
}

export const instructionsFile = (ws: string, env: NodeJS.ProcessEnv) => env.CONDUCTOR_FILE ? resolve(env.CONDUCTOR_FILE) : join(ws, ".orquestra-conductor.md");

/** The claude command line (without the executable). The instructions go by file, so no shell ever sees their text. */
export function claudeArgs(ws: string, a: Pick<Args, "model" | "resume">, file: string, name = ""): string[] {
  return [...(a.resume ? ["--resume", a.resume] : []), "-n", sessionName(ws, name),
    ...(a.model ? ["--model", modelId(a.model)] : []), "--append-system-prompt-file", file];
}

export async function conductor(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); return 0; }
  const ws = findWorkspace(process.cwd(), process.env);
  const { cfg } = loadConfig(ws);
  const a = parseArgs(argv, [...Object.keys(CONDUCTORS), ...Object.keys((cfg.agents ?? {}) as Obj)], claudeAccounts().map((a) => a.name));
  if (a.help) { console.log(USAGE); return 0; }
  if (a.error) { console.error(a.error); return 2; }
  if (!ws) {
    console.error("no .orquestra-conductor.md here: cd into a workspace (orq setup --workspace <dir>) or set CONDUCTOR_WS");
    return 2;
  }
  const file = instructionsFile(ws, process.env);
  if (!existsSync(file)) { console.error(`${"conductor instructions not found"}: ${file}`); return 2; }

  const { name } = conductorIdentity(conductorEnv(process.env), false);
  let command;
  try { command = launch(cfg, a, ws, file, name); }
  catch (e) { console.error((e as Error).message); return 1; }
  const env = withOwnProc(conductorEnv(command.env));
  if (command.agent === "claude") seedClaudeTrust(env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), [ws]);
  if (!command.argv.length || !onPath(command.argv[0])) { console.error(`orq conductor: executable not found: ${command.argv[0] ?? "(empty template)"}`); return 1; }
  await instructions([command.agent === "claude" ? "claude" : "agents", "-w", ws, "--conductor", command.agent]);

  if (process.env.HERDR_ENV === "1" && process.env.HERDR_PANE_ID)
    spawnSync("herdr", ["pane", "rename", process.env.HERDR_PANE_ID, "conductor"], { stdio: "ignore", timeout: 5_000 });

  process.chdir(ws);
  // Rule 9: a second launch under the same CHOSEN fixed id (outside herdr) is refused while a confirmed-alive
  // process already holds it — checked and (the agent's session exists only once it starts, except a resumed
  // one) registered under the claims lock, which is released before the agent itself starts. The id/kind are
  // resolved here too, before the agent runs: once it does, it binds the launch (conductor-id.ts's `holdsLaunch`),
  // so re-resolving later from this same `env` (the agent's own wrapper, not the agent) would see no identity at
  // all — the periodic renewal below uses what's resolved right here instead.
  await acquire("claims", process.pid, "conductor");
  let identity: { me: string; kind: "herdr" | "id" };
  try {
    const dup = duplicateHolder(ws, env);
    if (dup) {
      console.error(`orq conductor: ORQ_CONDUCTOR_ID ${env.ORQ_CONDUCTOR_ID} is already held by ${nameOf(dup) || field(dup, "pane")}; set another ORQ_CONDUCTOR_ID.`);
      return 2;
    }
    identity = conductorIdentity(env, false);
    try { registerConductor(ws, env, { session: a.resume }); } catch { /* best effort */ }
  } finally { release("claims", process.pid); }
  if (identity.me) setInterval(() => renewRegistrationAt(ws, identity.me, identity.kind), RENEW_INTERVAL_MS).unref();
  return runCapped(command.argv[0], command.argv.slice(1), { mode: "off", env, cwd: ws, quote: true, tty: true });
}
