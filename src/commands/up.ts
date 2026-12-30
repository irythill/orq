/** Opens a conductor workspace in a tmux session, leaving tmux as an optional terminal backend. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../spawn.js";
import { claudeAccounts } from "../accounts.js";
import { ALIASES, onPath } from "../agents.js";
import { loadConfig, type Obj } from "../config.js";
import { alive } from "../lock.js";
import { stateDir, workspaceOfPrefix } from "../paths.js";
import { duplicateHolder, nameOf } from "./claim.js";
import { parseArgs, findWorkspace, USAGE as CONDUCTOR_USAGE } from "./conductor.js";
import { dur } from "./board.js";

const field = (t: string, k: string) => new RegExp(`${k}=(\\S+)`).exec(t)?.[1] ?? "";

export const USAGE = "orq up [<workspace>] [agent] [account|-] [model] [--print]   open a conductor workspace in tmux";

const cliPath = fileURLToPath(new URL("../cli.js", import.meta.url));

/** A tmux-safe stable name derived from the workspace folder. */
export function sessionName(workspace: string): string {
  const folder = basename(resolve(workspace)) || "workspace";
  const safe = folder.replace(/[^A-Za-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "workspace";
  return `orq-${safe}`;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export interface UpPlan { session: string; workspace: string; commands: string[][]; attach: string[] }

const bindingGuard = "#{&&:#{@orq_ws},#{@orq_session}}";

/** Builds all commands for a new session; the same plan backs --print and execution. */
export function plan(workspace: string, args: string[], commandPath = cliPath): UpPlan {
  const session = sessionName(workspace);
  const conductor = ["env", "ORQ_TERMINAL=tmux", `ORQ_CONDUCTOR_ID=${session}`, process.execPath, commandPath, "conductor", ...args].map(shq).join(" ");
  const orq = `${shq(process.execPath)} ${shq(commandPath)}`;
  const server = "tmux -S #{q:socket_path}";
  const windows = `${server} choose-tree -Zw -t #{pane_id} -f '##{==:##{session_id},#{session_id}}'`;
  const answer = shq(`${orq} up --answer #{pane_id} '#{session_id}'`);
  const popup = `${server} display-popup -EE -c #{q:client_name} ${answer}`;
  const window = `${server} new-window -t '#{session_id}:' -n answer ${answer}`;
  // run-shell expands the source pane and client before tmux opens another terminal.
  const answerWindow = `case #{q:version} in [012].*|3.[01]|3.[01][!0-9]*) ${window} ;; *) ${popup} ;; esac`;
  const commands = [
    ["new-session", "-d", "-s", session, "-n", "conductor", "-c", workspace, conductor],
    ["set-environment", "-t", session, "ORQ_TERMINAL", "tmux"],
    ["set-option", "-t", session, "@orq_ws", workspace],
    ["set-option", "-t", session, "@orq_session", session],
    ["set-option", "-t", session, "status-interval", "15"],
    ["set-option", "-t", session, "status-right-length", "100"],
    ["set-option", "-t", session, "status-right", `#[fg=colour39]orq #[default]#(${orq} board --line -w ${shq(workspace)})`],
    ["bind-key", "-T", "prefix", "w", "if-shell", "-F", bindingGuard, `run-shell -b ${shq(windows)}`, "choose-tree -Zw"],
    ["bind-key", "-T", "prefix", ".", "if-shell", "-F", bindingGuard, `run-shell -b ${shq(answerWindow)}`, "command-prompt { move-window -t '%%' }"],
  ];
  const attach = process.env.TMUX ? ["switch-client", "-t", session] : ["attach-session", "-t", session];
  return { session, workspace, commands, attach };
}

function tmux(args: string[], cwd?: string): ReturnType<typeof spawnSync> {
  return spawnSync("tmux", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Keep the existing command for sessions without the orq options. */
function bindingWithFallback(command: string[]): string[] | undefined {
  const key = command[3];
  const listed = tmux(["list-keys", "-T", "prefix", key]);
  if (listed.status !== 0) return command;
  const match = /^bind(?:-key)?\s+((?:(?:-r|-N\s+(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+))\s+)*)-T\s+prefix\s+(\S+)\s+(.+)$/
    .exec(String(listed.stdout ?? "").trim());
  if (!match || match[2] !== key) return command;
  const previous = match[3];
  if (previous.includes(bindingGuard)) return undefined;
  if (/^if(?:-shell)?\s+-F\s+["']?#\{@orq_ws\}["']?\s/.test(previous)
    && (key === "w" ? previous.includes("choose-window -t orq-") : previous.includes("up --answer"))) return command;
  const binding = [...command.slice(0, -1), previous];
  if (/(^|\s)-r(\s|$)/.test(match[1])) binding.splice(1, 0, "-r");
  return binding;
}

interface Answer { prefix: string; title: string; status: string; at: number }

/** Build the numbered menu from recorded answers in the session's workspace. */
export function recentAnswers(answers: Answer[], workspace: string, now: number) {
  return answers.filter((a) => workspaceOfPrefix(a.prefix) === workspace).sort((a, b) => b.at - a.at).slice(0, 15)
    .map((a, i) => ({
      file: `${a.prefix}.out.md`,
      label: `${i + 1}. ${a.title.replace(/[\x00-\x1f\x7f]/g, " ")} ${a.status} ${dur(Math.max(0, Math.floor((now - a.at) / 1000)))}`,
    }));
}

export function selectAnswer(answers: ReturnType<typeof recentAnswers>, choice: string): string | undefined {
  const number = choice.trim();
  return /^\d+$/.test(number) ? answers[Number(number) - 1]?.file : undefined;
}

interface AnswerRun { prefix: string; title?: string; status?: string; at: string; end?: string; pid?: number }

/** A prefix can be reused, so only its latest state describes the current pane and answer files. */
function answerRuns(): AnswerRun[] {
  const dir = join(stateDir(), "agents"), latest = new Map<string, AnswerRun>();
  let files: string[];
  try { files = readdirSync(dir); } catch { return []; }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const run = JSON.parse(readFileSync(join(dir, file), "utf8")) as AnswerRun;
      const at = Date.parse(run.at), previous = latest.get(run.prefix);
      if (typeof run.prefix === "string" && Number.isFinite(at) && (!previous || at > Date.parse(previous.at))) latest.set(run.prefix, run);
    } catch { /* a single unreadable run does not hide other answers */ }
  }
  return [...latest.values()];
}

const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

/** Opens a live pane's answer or offers recent answers from its session's workspace. */
export async function openAnswer(pane = "", session = ""): Promise<number> {
  if (!/^%\d+$/.test(pane) || !/^\$\d+$/.test(session)) return 2;
  const result = tmux(["show-options", "-qv", "-t", session, "@orq_ws"]);
  const workspace = String(result.stdout ?? "").replace(/\r?\n$/, "");
  if (result.status !== 0 || !workspace) return 2;
  const answers: Answer[] = [];
  for (const run of answerRuns()) {
    const file = `${run.prefix}.out.md`;
    if (!existsSync(file)) continue;
    const ws = workspaceOfPrefix(run.prefix);
    const live = !run.end && !["ok", "fail", "killed"].includes(run.status ?? "") && alive(run.pid ?? 0);
    if (live && (!ws || ws === workspace) && read(`${run.prefix}.pane`).trim() === `tmux:${pane}`) return pageAnswer(file);
    if (ws !== workspace) continue;
    const done = read(`${run.prefix}.done`);
    const doneAt = Date.parse(done.match(/\bat=(\S+)/)?.[1] ?? "");
    const status = doneAt >= Date.parse(run.at) ? done.match(/\bstatus=(\S+)/)?.[1] : undefined;
    const at = status ? doneAt : Date.parse(run.end ?? run.at);
    answers.push({ prefix: run.prefix, title: run.title || basename(run.prefix), status: status ?? run.status ?? (live ? "running" : "died"), at });
  }
  const menu = recentAnswers(answers, workspace, Date.now());
  if (!menu.length) {
    console.error("orq up: no agent answers recorded for this workspace");
    return 1;
  }
  console.log(menu.map((item) => item.label).join("\n"));
  process.stdout.write("Answer number (Enter to close): ");
  const input = createInterface({ input: process.stdin });
  try {
    for await (const choice of input) {
      if (!choice.trim()) return 0;
      const file = selectAnswer(menu, choice);
      if (file) {
        input.close();
        process.stdin.pause();
        return pageAnswer(file);
      }
      process.stdout.write("Choose a number from the list: ");
    }
  } finally { input.close(); }
  return 0;
}

function pageAnswer(answer: string): number {
  const pager = process.env.PAGER || "less";
  const result = spawnSync("sh", ["-c", `exec ${pager} "$1"`, "orq-up", answer], { stdio: "inherit" });
  return result.status ?? 1;
}

export function parseUpArgs(argv: string[]): { workspaceArg?: string; rest: string[]; print: boolean; help: boolean; error?: string } {
  const tokens: { value: string; positional: boolean }[] = [];
  let print = false, help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--print" || a === "--dry-run") print = true;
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
  return { workspaceArg, rest, print, help, error: parsed.error };
}

export async function up(argv: string[]): Promise<number> {
  if (argv[0] === "--answer") return openAnswer(argv[1], argv[2]);
  const a = parseUpArgs(argv);
  if (a.help) { console.log(`${USAGE}\n  ${CONDUCTOR_USAGE}`); return 0; }
  if (a.error) { console.error(a.error); return 2; }
  const cwd = process.cwd();
  const ws = a.workspaceArg ? resolve(cwd, a.workspaceArg) : findWorkspace(cwd, process.env);
  if (!ws) {
    console.error("no .orquestra-conductor.md here: cd into a workspace or set CONDUCTOR_WS");
    return 2;
  }
  const cfg = loadConfig(ws).cfg;
  const parsed = parseArgs(a.rest, [...["claude", "codex", "opencode", "copilot", "antigravity"], ...Object.keys((cfg.agents ?? {}) as Obj)], claudeAccounts().map((x) => x.name));
  if (parsed.error) { console.error(parsed.error); return 2; }
  const p = plan(ws, a.rest);
  if (a.print) { console.log([...p.commands.map((c) => `tmux ${c.map(shq).join(" ")}`), `tmux ${p.attach.map(shq).join(" ")}`].join("\n")); return 0; }
  if (process.platform === "win32" || !onPath("tmux")) {
    console.error("orq up requires tmux on PATH; use orq conductor in a terminal instead");
    return 2;
  }
  const has = tmux(["has-session", "-t", p.session]);
  if (has.status === 0) {
    if (a.rest.length) console.log(`orq up: session ${p.session} already exists; extra arguments ignored`);
  } else {
    // Rule 9: the same check `orq conductor` makes before registering, so the user sees this message instead of
    // a tmux window that just closes once the conductor it starts refuses for the same reason.
    const dup = duplicateHolder(ws, { ...process.env, ORQ_CONDUCTOR_ID: p.session, HERDR_PANE_ID: "" });
    if (dup) {
      console.error(`orq up: ORQ_CONDUCTOR_ID ${p.session} is already held by ${nameOf(dup) || field(dup, "pane")}; close it, or set another ORQ_CONDUCTOR_ID.`);
      return 2;
    }
    for (const planned of p.commands) {
      const command = planned[0] === "bind-key" ? bindingWithFallback(planned) : planned;
      if (!command) continue;
      const r = tmux(command);
      if (r.status !== 0) { console.error(String(r.stderr || "").trim() || `orq up: tmux ${command[0]} failed`); return 1; }
    }
  }
  const attached = tmux(p.attach);
  if (attached.status !== 0) { console.error(String(attached.stderr || "").trim() || "orq up: tmux attach failed"); return 1; }
  return 0;
}
