/** Opens a conductor workspace in a tmux session, leaving tmux as an optional terminal backend. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeAccounts } from "../accounts.js";
import { ALIASES, onPath } from "../agents.js";
import { loadConfig, type Obj } from "../config.js";
import { m } from "../i18n.js";
import { stateDir } from "../paths.js";
import { parseArgs, findWorkspace, USAGE as CONDUCTOR_USAGE } from "./conductor.js";

export const USAGE = m(
  "orq up [<workspace>] [agent] [account|-] [model] [--print]   open a conductor workspace in tmux",
  "orq up [<workspace>] [agente] [conta|-] [modelo] [--print]   abre um workspace de conductor no tmux",
);

const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));

/** A tmux-safe stable name derived from the workspace folder. */
export function sessionName(workspace: string): string {
  const folder = basename(resolve(workspace)) || "workspace";
  const safe = folder.replace(/[^A-Za-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "workspace";
  return `orq-${safe}`;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export interface UpPlan { session: string; workspace: string; commands: string[][]; attach: string[] }

/** Builds all commands for a new session; the same plan backs --print and execution. */
export function plan(workspace: string, args: string[], commandPath = cliPath): UpPlan {
  const session = sessionName(workspace);
  const conductor = [process.execPath, commandPath, "conductor", ...args].map(shq).join(" ");
  const orq = `${shq(process.execPath)} ${shq(commandPath)}`;
  const commands = [
    ["new-session", "-d", "-s", session, "-n", "conductor", "-c", workspace, "-e", "ORQ_TERMINAL=tmux", "-e", `ORQ_CONDUCTOR_ID=${session}`, conductor],
    ["set-environment", "-t", session, "ORQ_TERMINAL", "tmux"],
    ["set-environment", "-t", session, "ORQ_CONDUCTOR_ID", session],
    ["set-option", "-t", session, "@orq_ws", workspace],
    ["set-option", "-t", session, "@orq_session", session],
    ["set-option", "-t", session, "status-interval", "15"],
    ["set-option", "-t", session, "status-right-length", "100"],
    ["set-option", "-t", session, "status-right", `#[fg=colour39]orq #[default]#(${orq} board --line -w ${shq(workspace)})`],
    ["bind-key", "-T", "prefix", "w", "if", "-F", "#{@orq_ws}", `choose-window -t ${session}`],
    ["bind-key", "-T", "prefix", ".", "if", "-F", "#{@orq_ws}", `if-shell -F '#{>=:#{version},3.2}' 'display-popup -E \"${orq} up --answer\"' 'new-window -n answer \"${orq} up --answer\"'`],
  ];
  const attach = process.env.TMUX ? ["switch-client", "-t", session] : ["attach-session", "-t", session];
  return { session, workspace, commands, attach };
}

function tmux(args: string[], cwd?: string): ReturnType<typeof spawnSync> {
  return spawnSync("tmux", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Locates the answer belonging to the tmux pane in the current window, then opens it with the configured pager. */
export function openAnswer(): number {
  const pane = String(tmux(["display-message", "-p", "#{pane_id}"]).stdout ?? "").trim();
  if (!pane) { console.error(m("orq up: could not identify the current tmux pane", "orq up: não foi possível identificar o pane atual do tmux")); return 2; }
  let answer = "";
  try {
    for (const file of readdirSync(join(stateDir(), "agents"))) {
      if (!file.endsWith(".json")) continue;
      const state = JSON.parse(readFileSync(join(stateDir(), "agents", file), "utf8")) as { prefix?: string };
      if (!state.prefix) continue;
      const where = readFileSync(`${state.prefix}.pane`, "utf8").trim();
      if (where === `tmux:${pane}` && existsSync(`${state.prefix}.out.md`)) { answer = `${state.prefix}.out.md`; break; }
    }
  } catch { /* state may change while a run exits */ }
  if (!answer) { console.error(m("orq up: no agent answer is recorded for this window", "orq up: nenhuma resposta de agente registrada para esta janela")); return 1; }
  const pager = process.env.PAGER || "less";
  const result = spawnSync("sh", ["-c", `exec ${pager} "$1"`, "orq-up", answer], { stdio: "inherit" });
  return result.status ?? 1;
}

export function parseUpArgs(argv: string[]): { workspaceArg?: string; rest: string[]; print: boolean; answer: boolean; help: boolean; error?: string } {
  const tokens: { value: string; positional: boolean }[] = [];
  let print = false, answer = false, help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--print" || a === "--dry-run") print = true;
    else if (a === "--answer") answer = true;
    else if (a === "-h" || a === "--help") help = true;
    else if (a === "--agent" || a === "-r" || a === "--resume") { tokens.push({ value: a, positional: false }, { value: argv[++i] ?? "", positional: false }); }
    else tokens.push({ value: a, positional: !a.startsWith("-") });
  }
  let workspaceArg: string | undefined;
  const first = tokens.find((t) => t.positional);
  if (first) {
    const firstValue = first.value;
    const alias = ALIASES[firstValue] ?? firstValue;
    const knownAgent = Object.hasOwn(loadConfig().cfg.agents as Obj ?? {}, alias) || ["claude", "codex", "opencode", "copilot", "antigravity"].includes(alias);
    if (tokens.filter((t) => t.positional).length > 1 || isAbsolute(firstValue) || firstValue.startsWith(".") || firstValue.includes("/") || existsSync(resolve(firstValue)) || !knownAgent) {
      workspaceArg = firstValue;
      tokens.splice(tokens.indexOf(first), 1);
    }
  }
  const rest = tokens.map((t) => t.value);
  const parsed = parseArgs(rest, undefined, claudeAccounts().map((x) => x.name));
  return { workspaceArg, rest, print, answer, help, error: parsed.error };
}

export async function up(argv: string[]): Promise<number> {
  const a = parseUpArgs(argv);
  if (a.answer) return openAnswer();
  if (a.help) { console.log(`${USAGE}\n  ${CONDUCTOR_USAGE}`); return 0; }
  if (a.error) { console.error(a.error); return 2; }
  const cwd = process.cwd();
  const ws = a.workspaceArg ? resolve(cwd, a.workspaceArg) : findWorkspace(cwd, process.env);
  if (!ws) {
    console.error(m("no .orquestra-conductor.md here: cd into a workspace or set CONDUCTOR_WS", "não há .orquestra-conductor.md aqui: entre num workspace ou defina CONDUCTOR_WS"));
    return 2;
  }
  const cfg = loadConfig(ws).cfg;
  const parsed = parseArgs(a.rest, [...["claude", "codex", "opencode", "copilot", "antigravity"], ...Object.keys((cfg.agents ?? {}) as Obj)], claudeAccounts().map((x) => x.name));
  if (parsed.error) { console.error(parsed.error); return 2; }
  const p = plan(ws, a.rest);
  if (a.print) { console.log([...p.commands.map((c) => `tmux ${c.map(shq).join(" ")}`), `tmux ${p.attach.map(shq).join(" ")}`].join("\n")); return 0; }
  if (process.platform === "win32" || !onPath("tmux")) {
    console.error(m("orq up requires tmux on PATH; use orq conductor in a terminal instead", "orq up precisa do tmux no PATH; use orq conductor em um terminal"));
    return 2;
  }
  const has = tmux(["has-session", "-t", p.session]);
  if (has.status === 0) {
    if (a.rest.length) console.log(m(`orq up: session ${p.session} already exists; extra arguments ignored`, `orq up: a sessão ${p.session} já existe; argumentos extras ignorados`));
  } else {
    for (const command of p.commands) {
      const r = tmux(command);
      if (r.status !== 0) { console.error(String(r.stderr || "").trim() || `orq up: tmux ${command[0]} failed`); return 1; }
    }
  }
  const attached = tmux(p.attach);
  if (attached.status !== 0) { console.error(String(attached.stderr || "").trim() || "orq up: tmux attach failed"); return 1; }
  return 0;
}
