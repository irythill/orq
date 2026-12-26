/** Normalized progress fields and the mapping from board rows to live evidence. */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { alive } from "./lock.js";
import { type Obj } from "./config.js";
import { stateDir } from "./paths.js";
import { roleFromPrefix } from "./roles.js";
import { claudeTranscript } from "./run-guard.js";

export type ProgressPhase = "impl" | "fix" | "review" | "opinion" | "verify" | "baseline" | "unknown";
export type ProgressState = "queued" | "running" | "idle" | "blocked" | "ended" | "died" | "unknown";
export type AgentRunState = "running" | "idle" | "died" | "ok" | "fail" | "killed";
export interface ProgressAgent {
  unit: string; title: string; agent: string; model?: string; workspace?: string; pid: number; issue: string; label: string;
  state: AgentRunState; rc?: number; role?: string; herdrState?: string; prefix?: string; startedAt?: number;
}
export interface Progress {
  unit: string; kind: "agent" | "verify" | "baseline"; workspace?: string; issue?: string; label?: string; title?: string;
  phase: ProgressPhase; agent?: string; model?: string; startedAt?: number; state: ProgressState; status?: string;
  activity?: string; activityAt?: number; activitySource?: "log" | "transcript" | "screen" | "worktree"; observedAt: number;
}
export type ProgressReadObserver = (file: string) => void;

const obj = (f: string): Record<string, unknown> | undefined => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return undefined; } };
const epoch = (v: unknown): number | undefined => { const n = typeof v === "number" ? v : Date.parse(String(v ?? "")); return Number.isFinite(n) && n > 0 ? n : undefined; };
const compact = (s: string): string => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
const phaseOf = (label: string, role?: unknown): ProgressPhase => {
  if (typeof role === "string" && role) return ["impl", "fix", "review", "opinion"].includes(role) ? role as ProgressPhase : "unknown";
  const r = roleFromPrefix(label, false, false);
  return r === "watchdog" || r === "worker" ? "unknown" : r;
};

/** Parse safe tool/state labels from Claude, Codex, OpenCode and custom text streams. */
export function logActivity(log: string): string | undefined {
  for (const line of log.split(/\r?\n/).slice(-80).reverse()) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line) as Record<string, any>;
      const tool = j.message?.content?.filter((c: any) => c.type === "tool_use").at(-1)?.name
        ?? (j.type === "tool_use" ? j.part?.tool : undefined)
        ?? (j.type?.startsWith("item.") ? j.item?.name ?? j.item?.tool ?? j.item?.type : undefined);
      if (tool) return compact(String(tool));
      if (j.type === "assistant" && j.message?.content?.some((c: any) => c.type === "text" && c.text)) return "assistant";
    } catch { if (!line.trim().startsWith("{")) return undefined; /* skip malformed or half-written JSON */ }
  }
  return undefined;
}

/** Milliseconds inactive after the shared five minute threshold; missing evidence stays absent. */
export function inactivityMs(now: number, activityAt?: number): number | undefined {
  if (activityAt === undefined) return undefined;
  const age = Math.max(0, now - activityAt);
  return age >= 300_000 ? age : undefined;
}

/** Coalesce repeated headless output labels while preserving every new activity time in memory. */
export function createProgressRecorder(write: (record: { activity: string; activityAt: number; activitySource: string }) => void,
  clock: () => number = Date.now) {
  let current: { activity: string; activityAt: number; activitySource: string } | undefined;
  let saved: { activity: string; activityAt: number; activitySource: string } | undefined;
  let lastWrite = -Infinity;
  return {
    record(activity: string, source: string, immediate = source !== "log") {
      const value = { activity: compact(activity), activityAt: clock(), activitySource: source };
      if (!value.activity) return;
      const changedLabel = value.activity !== current?.activity || source !== current.activitySource;
      current = value;
      if (immediate || changedLabel || value.activityAt - lastWrite >= 5_000) {
        write(value); saved = value; lastWrite = value.activityAt;
      }
    },
    flush() { if (current && current !== saved) { write(current); saved = current; lastWrite = current.activityAt; } },
    get current() { return current; },
  };
}

/** Normalize a terminal reading before comparing it with the last tick. */
export function normalizeProgressScreen(screen: string): string {
  return screen.split(/\r?\n/).map((line) => line.replace(/[0-9]/g, "").replace(/^\s*[·•◦✢✳✶✻✽*\u2800-\u28ff◐◓◑◒]\s?/, "").trimEnd()).join("\n").trim();
}

/** Keep screen and worktree baselines in runner memory and emit only safe state labels. */
export function createTuiEvidence(record: (activity: string, source: "screen" | "worktree") => void) {
  let screenBase: string | undefined, treeBase: string | undefined;
  return (screen?: string, tree?: string): void => {
    if (screen !== undefined) {
      const normalized = normalizeProgressScreen(screen), prior = screenBase;
      if (prior !== normalized) { screenBase = normalized; if (prior !== undefined) record("screen changed", "screen"); }
    }
    if (tree !== undefined && treeBase !== tree) {
      const prior = treeBase; treeBase = tree; if (prior !== undefined) record("worktree changed", "worktree");
    }
  };
}

/** Read at most the final 16 KB of a live run's log or transcript. */
function tail(file: string, observe?: ProgressReadObserver, bytes = 16_384): { text: string; at?: number; partialFirstLine?: boolean } {
  let fd: number | undefined;
  try {
    observe?.(file);
    fd = openSync(file, "r");
    const size = fstatSync(fd).size, from = Math.max(0, size - bytes), buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, buffer, 0, buffer.length, from);
    const before = Buffer.alloc(1);
    if (from > 0) readSync(fd, before, 0, 1, from - 1);
    return { text: buffer.toString("utf8"), at: fstatSync(fd).mtimeMs, partialFirstLine: from > 0 && before[0] !== 10 };
  } catch { return { text: "" }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const transcriptCache = new Map<string, string>();
export function transcriptPath(config: string, session: string): string | undefined {
  const key = config + "\0" + session;
  const cached = transcriptCache.get(key);
  if (cached) return cached;
  const found = claudeTranscript(config, session);
  if (found) transcriptCache.set(key, found);
  return found;
}

/** One piece of evidence (a run's registry reading, its live log tail, or — TUI Claude — its transcript) with the
 *  time it was observed, so the freshest of several sources can be picked by `latestActivity`. */
export interface EvidenceCandidate { activity: string; at: number; source: Progress["activitySource"] }

/** The freshest of a run's evidence candidates, by timestamp — the one thing both `agentProgress` (reading
 *  everything from disk) and a live runner (already holding some of it in memory) must agree on, so a Claude
 *  screen session whose only real evidence is its transcript isn't judged quiet from a stale worktree reading. */
export function latestActivity(candidates: EvidenceCandidate[]): EvidenceCandidate | undefined {
  return candidates.reduce<EvidenceCandidate | undefined>((best, c) => (!best || c.at > best.at ? c : best), undefined);
}

export function transcriptEvidence(file: string, now: number, observe?: ProgressReadObserver): { activity: string; at: number } | undefined {
  const first = tail(file, observe), parse = (text: string, modifiedAt?: number) => {
    for (const line of text.split(/\r?\n/).reverse()) {
      try {
        const j = JSON.parse(line) as Record<string, any>, activity = logActivity(line);
        if (activity) return { activity, at: epoch(j.timestamp) ?? modifiedAt ?? now };
      } catch { /* partial transcript line */ }
    }
    return undefined;
  };
  const activity = parse(first.text, first.at);
  return activity ?? (first.partialFirstLine ? parse(tail(file, observe, 262_144).text, first.at) : undefined);
}

/** Map board-authoritative agent rows and read evidence only for rows that are still live. */
function agentProgress(a: ProgressAgent, now: number, observe?: ProgressReadObserver): Progress {
  const terminal = a.state === "ok" || a.state === "fail" || a.state === "killed";
  const live = a.state === "running" || a.state === "idle";
  const p: Progress = { unit: a.unit, kind: "agent", ...(a.workspace ? { workspace: a.workspace } : {}), issue: a.issue,
    label: a.label, title: a.title, phase: phaseOf(a.label, a.role), agent: a.agent, ...(a.model ? { model: a.model } : {}),
    ...(a.startedAt ? { startedAt: a.startedAt } : {}), state: live ? (a.state === "idle" ? "idle" : a.herdrState === "blocked" ? "blocked" : "running")
      : terminal ? "ended" : "died", ...(terminal ? { status: a.state } : {}), observedAt: now };
  if (!live || !a.prefix) return p;
  const state = obj(join(stateDir(), "agents", a.unit + ".json"));
  const recorded = state?.progress && typeof state.progress === "object" ? state.progress as Record<string, unknown> : {};
  const candidates: EvidenceCandidate[] = [];
  const savedAt = epoch(recorded.activityAt);
  if (savedAt && typeof recorded.activity === "string" && ["log", "screen", "worktree"].includes(String(recorded.activitySource)))
    candidates.push({ activity: compact(recorded.activity), at: savedAt, source: recorded.activitySource as Progress["activitySource"] });
  let log = tail(a.prefix + ".log", observe), parsedLog = logActivity(log.text);
  if (!parsedLog && log.partialFirstLine) { log = tail(a.prefix + ".log", observe, 262_144); parsedLog = logActivity(log.text); }
  if (log.text.trim()) candidates.push({ activity: parsedLog ?? "output", at: log.at ?? now, source: "log" });
  const job = obj(a.prefix + ".job.json");
  if (job?.tui && job.format === "claude" && typeof job.session === "string") {
    const env = job.env as Record<string, unknown> | undefined;
    const config = typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR
      : process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const path = transcriptPath(config, job.session), evidence = path ? transcriptEvidence(path, now, observe) : undefined;
    if (evidence) candidates.push({ ...evidence, source: "transcript" });
  }
  const latest = latestActivity(candidates);
  if (latest) Object.assign(p, { activity: latest.activity, activityAt: latest.at, activitySource: latest.source });
  return p;
}

function lockState(pid: number): "queued" | "running" | undefined {
  try {
    for (const file of readdirSync(join(stateDir(), "locks", "verify"))) {
      const entry = obj(join(stateDir(), "locks", "verify", file));
      if (entry && Number(entry.pid) === pid) return entry.held ? "running" : "queued";
    }
  } catch { /* no queue */ }
  return undefined;
}

export const fileTime = (file: string): number | undefined => { try { return statSync(file).mtimeMs; } catch { return undefined; } };

function testProgress(workspace: string, folder: string, kind: "verify" | "baseline", now: number, retentionMs: number,
  observe?: ProgressReadObserver): Progress[] {
  let names: string[] = []; try { names = readdirSync(folder); } catch { return []; }
  const out: Progress[] = [], seen = new Set<string>();
  const add = (prefix: string, live: boolean): void => {
    if (seen.has(prefix)) return;
    const pidFile = prefix + ".pid", doneFile = prefix + ".done";
    const job = obj(prefix + ".job.json"); if (!job || job.cmd !== kind) return;
    seen.add(prefix);
    let state: ProgressState, status: string | undefined, startedAt: number | undefined;
    if (live) {
      let pid = 0; try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { return; }
      state = lockState(pid) === "queued" ? "queued" : "running";
      startedAt = fileTime(pidFile) ?? fileTime(prefix + ".job.json");
    } else {
      let done = ""; try { done = readFileSync(doneFile, "utf8"); } catch { return; }
      status = /\bstatus=(\w+)/.exec(done)?.[1]; state = status ? "ended" : "died";
      startedAt = fileTime(prefix + ".job.json");
    }
    let evidence: { activity: string; at?: number } | undefined;
    if (live && kind === "verify") {
      let log = tail(prefix + ".log", observe), parsedLog = logActivity(log.text);
      if (!parsedLog && log.partialFirstLine) { log = tail(prefix + ".log", observe, 262_144); parsedLog = logActivity(log.text); }
      if (log.text.trim()) evidence = { activity: parsedLog ?? "test output", at: log.at };
    }
    out.push({ unit: kind + ":" + workspace + ":" + basename(dirname(prefix)) + ":" + basename(prefix), kind, workspace,
      ...(kind === "verify" ? { issue: basename(dirname(prefix)) } : {}), label: basename(prefix), title: String(job.title ?? ""), phase: kind, state,
      ...(status ? { status } : {}), ...(startedAt ? { startedAt } : {}),
      ...(evidence?.at ? { activity: evidence.activity, activityAt: evidence.at, activitySource: "log" } : {}), observedAt: now });
  };
  for (const name of names) {
    if (name.endsWith(".pid")) {
      const prefix = join(folder, name.slice(0, -4));
      let pid = 0; try { pid = Number(readFileSync(prefix + ".pid", "utf8").trim()); } catch { continue; }
      if (alive(pid)) add(prefix, true);
      else if (existsSync(prefix + ".done") && now - (fileTime(prefix + ".done") ?? now) <= retentionMs) add(prefix, false);
    }
  }
  for (const name of names) if (name.endsWith(".done")) {
    const done = join(folder, name);
    if (now - (fileTime(done) ?? now) <= retentionMs) add(done.slice(0, -5), false);
  }
  return out;
}

/** Collect agent mappings and scoped live/recent verify and baseline jobs. */
export function collectProgress(workspaces: string[] | undefined, agents: ProgressAgent[], now = Date.now(), retentionHours = 24,
  observe?: ProgressReadObserver): Progress[] {
  const selectedAgents = workspaces ? agents.filter((a) => Boolean(a.workspace && workspaces.includes(a.workspace))) : agents;
  const out = selectedAgents.map((a) => agentProgress(a, now, observe)), retentionMs = retentionHours * 3_600_000;
  for (const workspace of workspaces ?? []) {
    const root = join(workspace, ".orquestra");
    let issues: string[] = []; try { issues = readdirSync(root).filter((name) => name !== "baseline"); } catch { /* missing */ }
    for (const issue of issues) out.push(...testProgress(workspace, join(root, issue), "verify", now, retentionMs, observe));
    out.push(...testProgress(workspace, join(root, "baseline"), "baseline", now, retentionMs, observe));
  }
  return out.sort((a, b) => (a.startedAt ?? now) - (b.startedAt ?? now) || a.unit.localeCompare(b.unit));
}

// --- a run's own report that it looks wrong (GH-121 part 2): quiet / blocked / every -----------------------------

export interface ProgressPolicy { quietMin: number; everyMin: number }

/** [policy.progress]: minutes of silence before a run is flagged, and how often an EVERY status line repeats (0 =
 *  off for either); quiet_min = 0 also turns off the BLOCKED signal, below. Invalid values warn and fall back to
 *  the default. Read once at launch and carried in the job (Job.progress / TestJob.progress): never re-read mid-run. */
export function progressPolicy(cfg: Obj): ProgressPolicy {
  const p = ((cfg.policy ?? {}) as Obj).progress as Obj | undefined;
  const num = (key: string, def: number): number => {
    const raw = p?.[key] ?? def;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
    console.error(`orq: invalid policy.progress.${key} (${JSON.stringify(raw)}); using default ${def}`);
    return def;
  };
  return { quietMin: num("quiet_min", 15), everyMin: num("every_min", 0) };
}

/** How long herdr must have reported the run blocked (a dialog/question on its screen) before BLOCKED fires. */
const BLOCKED_MIN = 2;

/** Remembers what was already sent, across ticks, for one run's quiet/blocked/every decision; a new turn
 *  (`turnStartedAt` changing) clears it. */
export interface ProgressWatchState {
  turnStartedAt?: number;
  quietWarnedForBaseline?: number;
  blockedSince?: number;
  blockedWarned?: boolean;
  /** When the run was last seen leave "blocked": silence after that counts from here, not from whatever stale
   *  activity reading predates (or happened during) the block. */
  lastBlockEndAt?: number;
  lastEveryAt?: number;
  lastSentAt?: number;
}

export interface ProgressReading {
  /** Only "running" and "blocked" are an active turn; idle (a finished -T turn awaiting a follow-up), queued,
   *  ended, died or unknown never trigger a signal. */
  state: ProgressState;
  activity?: string;
  activityAt?: number;
  /** When the current turn began (e.g. `<prefix>.run.sh`'s mtime); undefined = unknown, no duration shown. */
  turnStartedAt?: number;
}

export type ProgressSignal =
  | { kind: "quiet"; activity?: string; silenceMs: number; runningMs?: number }
  | { kind: "blocked"; blockedMs: number }
  | { kind: "every"; runningMs?: number; activity?: string; sinceActivityMs?: number };

/**
 * One tick of the quiet/blocked/every decision: pure given `state`/`now`, mutating `s` to remember what was
 * already sent so each kind fires at most as often as its own rule allows — QUIET once per silence (again only
 * after new activity starts a new one), BLOCKED once per block, EVERY spaced by its own interval and never within
 * a minute of another line (quiet, blocked or a previous every). No evidence of activity at all (`activityAt`
 * undefined) never triggers QUIET; a non-"running"/"blocked" state never triggers anything. QUIET's silence is
 * measured from the latest of the last real activity, the turn's own start and the end of the last block — never
 * from a stale `activityAt` a follow-up's new turn, or the end of a block, has already made irrelevant.
 */
export function progressStep(s: ProgressWatchState, now: number, r: ProgressReading, pol: ProgressPolicy): ProgressSignal | undefined {
  if (s.turnStartedAt !== r.turnStartedAt) {
    s.turnStartedAt = r.turnStartedAt; s.quietWarnedForBaseline = undefined;
    s.blockedSince = undefined; s.blockedWarned = false; s.lastBlockEndAt = undefined; s.lastEveryAt = undefined;
  }
  if (r.state !== "blocked") {
    if (s.blockedSince !== undefined) s.lastBlockEndAt = now; // just unblocked
    s.blockedSince = undefined; s.blockedWarned = false;
  } else s.blockedSince ??= now;
  const runningMs = r.turnStartedAt !== undefined ? Math.max(0, now - r.turnStartedAt) : undefined;

  if (pol.quietMin > 0 && r.state === "blocked" && s.blockedSince !== undefined && !s.blockedWarned
    && now - s.blockedSince >= BLOCKED_MIN * 60_000) {
    s.blockedWarned = true; s.lastSentAt = now;
    return { kind: "blocked", blockedMs: now - s.blockedSince };
  }
  if (pol.quietMin > 0 && r.state === "running" && r.activityAt !== undefined) {
    const baseline = Math.max(r.activityAt, r.turnStartedAt ?? -Infinity, s.lastBlockEndAt ?? -Infinity);
    const silenceMs = now - baseline;
    if (silenceMs >= pol.quietMin * 60_000 && s.quietWarnedForBaseline !== baseline) {
      s.quietWarnedForBaseline = baseline; s.lastSentAt = now;
      return { kind: "quiet", activity: r.activity, silenceMs, runningMs };
    }
  }
  if (pol.everyMin > 0 && r.state === "running" && runningMs !== undefined) {
    const everyMs = pol.everyMin * 60_000;
    const due = s.lastEveryAt === undefined ? runningMs >= everyMs : now - s.lastEveryAt >= everyMs;
    const tooSoon = s.lastSentAt !== undefined && now - s.lastSentAt < 60_000;
    if (due && !tooSoon) {
      s.lastEveryAt = now; s.lastSentAt = now;
      return { kind: "every", runningMs, activity: r.activity, sinceActivityMs: r.activityAt !== undefined ? now - r.activityAt : undefined };
    }
  }
  return undefined;
}

/** "40m" / "2h3m" / "45s" (only for the rare sub-minute reading). */
export function durationLabel(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`;
}

/** The text after "[ORQ AGENT WARN] " for a progress signal — the caller must add that prefix itself before
 *  persisting or sending it (notify() and the durable inbox both store the line verbatim, with no prefix of their
 *  own). Only orq's own words, the activity label and durations: never the run's output, a path or its prompt. */
export function formatProgressWarn(title: string, sig: ProgressSignal): string {
  if (sig.kind === "blocked") return `${title} waiting for an answer on its screen for ${durationLabel(sig.blockedMs)}`;
  if (sig.kind === "quiet") {
    const running = sig.runningMs !== undefined ? `; running ${durationLabel(sig.runningMs)}` : "";
    return `${title} no activity seen for ${durationLabel(sig.silenceMs)} (last: ${sig.activity ?? "?"})${running}`;
  }
  const running = sig.runningMs !== undefined ? `running ${durationLabel(sig.runningMs)}` : "";
  const since = sig.sinceActivityMs !== undefined ? `, last activity ${durationLabel(sig.sinceActivityMs)} ago (${sig.activity ?? "?"})` : "";
  return `${title} ${running}${since}`.trimEnd();
}
