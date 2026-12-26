/** Normalized progress readings shared by the board, dashboard and `orq progress`. */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { argvModel } from "./agents.js";
import { alive } from "./lock.js";
import { killedRc } from "./process.js";
import { agentStateWorkspaces, stateDir, workspaceOfPrefix } from "./paths.js";
import { roleFromPrefix } from "./roles.js";
import { claudeTranscript } from "./run-guard.js";
import { endedRun } from "./commands/board.js";
import { readLog } from "./notice.js";

export type ProgressPhase = "impl" | "fix" | "review" | "opinion" | "verify" | "baseline" | "unknown";
export type ProgressState = "queued" | "running" | "idle" | "blocked" | "ended" | "died" | "unknown";
export interface Progress {
  unit: string; kind: "agent" | "verify" | "baseline"; workspace?: string; issue?: string; label?: string; title?: string;
  phase: ProgressPhase; agent?: string; model?: string; startedAt?: number; state: ProgressState; status?: string;
  activity?: string; activityAt?: number; activitySource?: "log" | "transcript" | "screen" | "worktree"; observedAt: number;
}

const obj = (f: string): Record<string, unknown> | undefined => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return undefined; } };
const epoch = (v: unknown): number | undefined => { const n = typeof v === "number" ? v : Date.parse(String(v ?? "")); return Number.isFinite(n) && n > 0 ? n : undefined; };
const phaseOf = (label: string, role?: unknown): ProgressPhase => {
  if (["impl", "fix", "review", "opinion"].includes(String(role))) return role as ProgressPhase;
  const fallback = roleFromPrefix(label, false, false);
  return fallback === "watchdog" || fallback === "worker" ? "unknown" : fallback;
};
const compactActivity = (s: string): string => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/** Parse a safe activity label from known agent stream formats. */
export function logActivity(log: string): string | undefined {
  for (const line of log.split(/\r?\n/).slice(-80).reverse()) {
    try {
      const j = JSON.parse(line) as Record<string, any>;
      const tool = j.message?.content?.filter((c: any) => c.type === "tool_use").at(-1)?.name
        ?? (j.type === "tool_use" ? j.part?.tool : undefined)
        ?? (j.type?.startsWith("item.") ? j.item?.name ?? j.item?.tool ?? j.item?.type : undefined);
      if (tool) return compactActivity(String(tool));
    } catch { /* partial or non-JSON line */ }
  }
  return undefined;
}

/** Read normalized state for agent and verify/baseline runs. */
export function collectProgress(workspaces?: string[], now = Date.now()): Progress[] {
  const out: Progress[] = [], dir = join(stateDir(), "agents");
  let files: string[] = []; try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { /* no agent state yet */ }
  for (const f of files) {
    const s = obj(join(dir, f)); if (!s || typeof s.prefix !== "string") continue;
    const prefix = s.prefix, workspace = workspaceOfPrefix(prefix), unit = f.slice(0, -5);
    if (workspaces && !workspaces.includes(workspace ?? "")) continue;
    const pid = Number(s.pid), status = typeof s.status === "string" ? s.status : undefined;
    const done = readSafe(`${prefix}.done`), doneStatus = /\bstatus=(ok|fail|killed)\b/.exec(done)?.[1];
    const live = alive(pid) && !status && !doneStatus;
    const terminalStatus = status ?? doneStatus;
    const at = epoch(s.at);
    const ended = (live || !terminalStatus) && at ? endedRun(prefix, at, Infinity, !alive(pid), readLog()) : undefined;
    const foundStatus = terminalStatus ?? ended?.status;
    const finalStatus = foundStatus === "ok" && killedRc(Number(s.rc) || Number(/\brc=(\d+)/.exec(done)?.[1]) || ended?.rc) ? "killed" : foundStatus;
    const logFile = `${prefix}.log`; let log = "", logAt: number | undefined;
    try { log = readFileSync(logFile, "utf8"); logAt = statSync(logFile).mtimeMs; } catch { /* missing output */ }
    const parsed = logActivity(log);
    const observed = s.progress && typeof s.progress === "object" ? s.progress as Record<string, unknown> : {};
    const candidates: { activity: string; at: number; source: Progress["activitySource"] }[] = [];
    const observedAt = epoch(observed.activityAt), observedActivity = typeof observed.activity === "string" ? observed.activity : undefined;
    if (observedAt && observedActivity && (observed.activitySource === "screen" || observed.activitySource === "worktree" || observed.activitySource === "log"))
      candidates.push({ activity: observedActivity, at: observedAt, source: observed.activitySource });
    else if (log.trim() && logAt) candidates.push({ activity: parsed ?? "output", at: logAt, source: "log" });
    const job = obj(`${prefix}.job.json`) as (Record<string, unknown> & { env?: Record<string, unknown> }) | undefined;
    if (job?.tui && job.format === "claude" && typeof job.session === "string") {
      const cdir = typeof job.env?.CLAUDE_CONFIG_DIR === "string" ? job.env.CLAUDE_CONFIG_DIR : undefined;
      const transcript = cdir ? claudeTranscript(cdir, job.session) : undefined;
      if (transcript) {
        try { const raw = readFileSync(transcript, "utf8"), label = logActivity(raw), at = statSync(transcript).mtimeMs; if (label) candidates.push({ activity: label, at, source: "transcript" }); } catch { /* partial transcript */ }
      }
    }
    const latest = candidates.sort((a, b) => b.at - a.at)[0];
    const activity = latest?.activity, activityAt = latest?.at, source = latest?.source;
    out.push({ unit, kind: "agent", ...(workspace ? { workspace } : {}), issue: basename(dirname(prefix)), label: basename(prefix),
      title: String(s.title ?? ""), phase: phaseOf(basename(prefix), s.role), agent: String(s.agent ?? "?"),
      ...(typeof s.model === "string" ? { model: s.model } : s.jobArgv ? { model: argvModel(s.jobArgv as string[]) } : {}),
      ...(at ? { startedAt: at } : {}), state: live && !ended ? (s.herdrState === "blocked" ? "blocked" : "running") : finalStatus ? "ended" : "died",
      ...(finalStatus ? { status: finalStatus } : {}), ...(activity ? { activity } : {}), ...(activityAt ? { activityAt } : {}), ...(source ? { activitySource: source } : {}), observedAt: now });
  }
  const roots = new Set([...(workspaces ?? []), ...agentStateWorkspaces().map((x) => x.workspace)]);
  for (const workspace of roots) {
    const root = join(workspace, ".orquestra"); let issues: string[] = []; try { issues = readdirSync(root); } catch { continue; }
    const folders = [...issues.map((issue) => [join(root, issue), issue] as const), [join(root, "baseline"), "baseline"] as const];
    for (const [d, issue] of folders) {
      let entries: string[] = []; try { entries = readdirSync(d); } catch { continue; }
      for (const f of entries.filter((x) => x.endsWith(".job.json"))) {
        const jobFile = join(d, f), j = obj(jobFile); if (!j || (j.cmd !== "verify" && j.cmd !== "baseline")) continue;
        const prefix = typeof j.out === "string" ? j.out : jobFile.slice(0, -".job.json".length), kind = j.cmd, pid = Number(readSafe(`${prefix}.pid`).trim());
        const doneText = readSafe(`${prefix}.done`), st = /\bstatus=(\w+)/.exec(doneText)?.[1];
        const queued = !existsSync(`${prefix}.done`) && lockState(kind, String(j.title ?? "")) === "queued";
        const logFile = `${prefix}.log`; let activity: string | undefined, activityAt: number | undefined;
        try { const raw = readFileSync(logFile, "utf8"); activity = kind === "verify" && raw.trim() ? "test output" : undefined; if (activity) activityAt = statSync(logFile).mtimeMs; } catch { /* no output */ }
        out.push({ unit: `${kind}:${workspace}:${issue}:${basename(prefix)}`, kind, workspace, issue, label: basename(prefix), title: String(j.title ?? ""), phase: kind,
          ...(typeof j.agent === "string" ? { agent: j.agent } : {}), ...(typeof j.model === "string" ? { model: j.model } : {}),
          ...(epoch(j.at) ?? fileEpoch(`${prefix}.pid`) ?? fileEpoch(jobFile) ? { startedAt: epoch(j.at) ?? fileEpoch(`${prefix}.pid`) ?? fileEpoch(jobFile) } : {}),
          state: queued ? "queued" : alive(pid) ? "running" : st ? "ended" : "died",
          ...(st ? { status: st } : {}), ...(activity ? { activity } : {}), ...(activityAt ? { activityAt } : {}), ...(activity ? { activitySource: "log" as const } : {}), observedAt: now });
      }
    }
  }
  return out.sort((a, b) => (a.startedAt ?? now) - (b.startedAt ?? now) || a.unit.localeCompare(b.unit));
}

const readSafe = (f: string): string => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
const fileEpoch = (f: string): number | undefined => { try { return statSync(f).mtimeMs; } catch { return undefined; } };
const lockState = (kind: string, title: string): "queued" | "running" | undefined => {
  try {
    for (const f of readdirSync(join(stateDir(), "locks", "verify"))) {
      const e = obj(join(stateDir(), "locks", "verify", f));
      if (e && e.label && String(e.label).includes(kind) && (title === "" || String(e.label).includes(title)) && alive(Number(e.pid)))
        return e.held ? "running" : "queued";
    }
  } catch { /* queue does not exist */ }
  return undefined;
};
