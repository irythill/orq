/** Renders the live orchestration board from orq's state files and cached quota/CI data. */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { freemem, homedir, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "../spawn.js";
import { claudeAccounts } from "../accounts.js";
import { colorMode } from "../banner.js";
import { collectCi, collectedAt, type CiEntry, loadCache as loadCiCache } from "../ci.js";
import { getPath, loadConfig, type Obj } from "../config.js";
import { writeAtomic } from "../fsutil.js";
import { agentDisplayName, argvModel } from "../agents.js";
import { inboxSignature, type OwnerSummary, summarizeByOwner } from "../inbox.js";
import { alive, status as lockStatus } from "../lock.js";
import { agentStateWorkspaces, expand, stateDir, workspaceOfPrefix } from "../paths.js";
import { killedRc, processTableAsync, treeMem, type ProcTable } from "../process.js";
import { cpuTicks, IDLE_MIN, idleFor, treeCpuTicks, type CpuBase, type RunnerCpuBase } from "../cpu.js";
import { collect, type Source } from "../quota.js";
import { collectRounds, mark, roundsSig, type Metrics } from "../rounds.js";
import { collectReviews, type ReviewHeads } from "../reviewed.js";
import { kfmt } from "../run-guard.js";
import { collectRuns, type Row, rows } from "../stats.js";
import { type Ev, pendingNotices, type Pending, readLog } from "../notice.js";
import { parsePlan, type Plan } from "../plan.js";
import { load as loadBlocks } from "./block.js";
import { roster, type RosterEntry } from "../enabled.js";
import { accountLabel, registrationFile } from "../conductor-id.js";
import { evaluateAsync } from "../lease.js";
import { herdrNamesAsync, nameOf } from "./claim.js";
import { setValue } from "./set.js";
import { collectProgress, inactivityMs, type Progress, type ProgressAgent } from "../progress.js";

export const USAGE = "orq board [-w <workspace>]... [--once] [--json] [--line] [--interval S]   live board: queue, agents, conductors, quota; without -w, includes workspaces of running agents";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
export const QTTL = 300_000;
// orq inbox --wait's own staleness window for the same CI data: someone is actively waiting on it, so 5 minutes
// (QTTL, the board's redraw-friendly window) would answer too late. The board's own TTL above is unchanged.
export const WAIT_CI_TTL = 60_000;
const HIDE_H = 6, RETENTION_H = 24;
type Table = ProcTable;

// --- snapshot ---------------------------------------------------------------------------------------------------
export interface Agent {
  unit: string; title: string; agent: string; display?: string; model?: string; host?: string; workspace?: string; pid: number; issue: string; label: string; prefix?: string; startedAt?: number;
  state: "running" | "idle" | "died" | "ok" | "fail" | "killed"; rc?: number; reason?: string; secs: number; age: number; idleSecs?: number; mem?: number; cap?: number; activity?: string;
  /** A process table was sampled, but this running agent's CPU tree couldn't be read (e.g. a protected process on
   *  Windows): idle can't be told either way, shown as "idle n/a" rather than silently assumed not idle. */
  idleUnknown?: boolean;
  /** Run guard readings (src/run-guard.ts), only those the agent's stream reports, and its latest warning. */
  meter?: { turns: number; tokens?: number; context?: number }; warning?: string; progress?: Progress; inactiveForMs?: number; role?: string; herdrState?: string;
}
export interface QItem { label: string; pid: number; secs: number; mem?: number }
export interface Conductor { id: string; kind: string; account: string; alive: boolean; unknown?: boolean; issues: string[]; name: string; rounds?: Record<string, Pick<Metrics, "rounds" | "max" | "level">> }
export interface BoardPlan { workspace: string; name: string; plan: Plan }
/** The review status of a front's current worktree HEAD. */
export interface BoardFront extends ReviewHeads { workspace: string; name: string; worktree: string; head: string; unreviewed: boolean }
export interface Quota { name: string; five: string; week: string; reset5h?: number; resetWeek?: number; note?: string; off?: boolean }
export interface Snapshot {
  at: string; mem: { used: number; total: number }; workspaces: string[];
  queue: { holders: QItem[]; waiters: QItem[] }; agents: Agent[]; conductors: Conductor[]; plans: BoardPlan[];
  fronts: BoardFront[];
  progress: Progress[];
  issueRounds?: { workspace: string; name: string; rounds: Pick<Metrics, "rounds" | "max" | "level"> }[];
  quota: { lines: Quota[]; age?: number }; ci: { entries: CiEntry[]; age?: number };
  blocks: Record<string, { until: number; reason?: string }>; scoreboard: Row[];
  roster?: RosterEntry[]; // every configured agent/account: enabled, disabled or blocked (orq dash)
  notices: Pending[]; // failures (last hour) whose notice was not delivered, or that the conductor has not acted on (src/notice.ts)
  inbox?: OwnerSummary[]; // unacked durable inbox events (src/inbox.ts) by effective owner, this scope's workspaces only
}

const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
const models = new Map<string, string | undefined>();

/** Unreviewed worktree lines shown in PLANS before the rest collapse into one count. */
const UNREVIEWED_LINES = 5;

function frontFolders(wss: string[]): { workspace: string; name: string }[] {
  return [...new Set(wss)].flatMap((workspace) => {
    try {
      return readdirSync(join(workspace, ".orquestra"), { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort().map((name) => ({ workspace, name }));
    } catch { return []; }
  });
}

async function frontReviews(folders: ReturnType<typeof frontFolders>): Promise<BoardFront[]> {
  const heads = new Map<string, Promise<string>>();
  const headOf = (worktree: string): Promise<string> => {
    const cached = heads.get(worktree);
    if (cached) return cached;
    const head = new Promise<string>((res) => {
      if (!existsSync(join(worktree, ".git"))) { res(""); return; }
      execFile("git", ["-C", worktree, "rev-parse", "--verify", "HEAD"], { timeout: 5000 }, (err, stdout) => res(err ? "" : stdout.trim()));
    });
    heads.set(worktree, head);
    return head;
  };
  const rows = await Promise.all(folders.flatMap(({ workspace, name }) =>
    [...collectReviews(join(workspace, ".orquestra", name))].map(async ([worktree, reviews]) => {
      const head = await headOf(worktree);
      return head ? { workspace, name, worktree, head, ...reviews, unreviewed: head !== reviews.lastApproved } : undefined;
    })));
  return rows.filter((row) => row !== undefined);
}

/** The model of a run recorded before its state file had one, from its job file; a rerun on the same prefix
 *  overwrites that file, so another unit's job says nothing about this run. */
function modelOf(prefix: string, unit: string): string | undefined {
  if (!models.has(unit)) {
    let v: string | undefined;
    try {
      const j = JSON.parse(read(`${prefix}.job.json`)) as { unit?: string; argv?: string[] };
      if (!j.unit || j.unit === unit) v = argvModel(j.argv ?? []);
    } catch { /* no job file */ }
    models.set(unit, v);
  }
  return models.get(unit);
}

/** Why a run recorded before its state file had a reason failed, from its .done when that file is this run's (written
 *  between its start and shortly after its end; a rerun on the same prefix rewrites it). */
const reasons = new Map<string, string | undefined>();
function reasonOf(prefix: string, unit: string, at: number, end: number | undefined): string | undefined {
  if (!reasons.has(unit)) {
    const d = read(`${prefix}.done`), t = Date.parse(field(d, "at"));
    reasons.set(unit, end !== undefined && t >= at && t <= end + 60_000 ? field(d, "reason") || undefined : undefined);
  }
  return reasons.get(unit);
}

/** How a run without a status in its state file ended, for a TUI screen killed before it could write one: the .done
 *  or retry .done written in its window (from its start until the next run on the prefix started), else the last done
 *  notice for it in `notices`, else, once its runner is gone (`gone`; a live screen may be on a typed follow-up), its
 *  last end of turn there as ok. Undefined while nothing says it ended. */
export function endedRun(prefix: string, at: number, until = Infinity, gone = true, notices: Ev[] = []): { status: Agent["state"]; rc?: number; end: number; reason?: string } | undefined {
  const inWindow = (t: number) => t >= at && t < until;
  const dir = dirname(prefix), base = basename(prefix);
  let tries: string[] = [];
  try { tries = readdirSync(dir).filter((f) => f.startsWith(`${base}.try`) && /^\.try\d+\.done$/.test(f.slice(base.length))).map((f) => join(dir, f)); } catch { /* no dir */ }
  for (const f of [`${prefix}.done`, ...tries]) {
    const d = read(f), t = Date.parse(field(d, "at")), st = field(d, "status");
    if (!inWindow(t) || !["ok", "fail", "killed"].includes(st)) continue;
    const rc = Number(field(d, "rc")), reason = field(d, "reason") || undefined;
    return { status: st === "ok" && killedRc(rc) ? "killed" : st as Agent["state"], ...(Number.isNaN(rc) ? {} : { rc }), end: t, ...(reason ? { reason } : {}) };
  }
  const answer = `answer: ${prefix}.out.md`;
  const n = notices.filter((e) => e.ev === "notice" && inWindow(e.at) && e.line?.endsWith(answer) && /\bstatus=(ok|fail|killed)\b/.test(e.line)).pop();
  if (n?.line) {
    const st = field(n.line, "status"), rc = Number(field(n.line, "rc")), reason = field(n.line, "reason") || undefined;
    return { status: st as Agent["state"], ...(Number.isNaN(rc) ? {} : { rc }), end: n.at, ...(reason ? { reason } : {}) };
  }
  if (!gone) return undefined;
  const turn = read(`${prefix}.turns`).split(/\r?\n/).map(Date.parse).filter(inWindow).pop();
  return turn === undefined ? undefined : { status: "ok", end: turn };
}

/** What the agent did last, from the tail of its log (stream JSON of claude/opencode, else the last text line). */
export function activity(log: string): string | undefined {
  const lines = log.split(/\r?\n/).slice(-40);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith("{")) continue;
    try {
      const j = JSON.parse(l);
      if (j.type === "assistant") {
        const t = (j.message?.content ?? []).filter((c: { type: string }) => c.type === "tool_use").pop();
        if (t) return `· ${t.name}`;
      } else if (j.type === "tool_use") return `· ${j.part?.tool ?? "tool"}`;
      else if (j.type === "text" && j.part?.text) return String(j.part.text);
    } catch { /* partial line */ }
  }
  return lines.filter((l) => l.trim() && !l.trim().startsWith("{")).pop();
}

function tail(file: string, bytes = 16_384): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size, b = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, b, 0, b.length, size - b.length);
    return b.toString("utf8");
  } catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}

// --- idle detection -----------------------------------------------------------------------------------------------
// An interactive (-T) agent that finished keeps its screen, and its pid, open: "running" for hours. Its tree's CPU
// time barely moves while it only waits. Samples persist in <state>/board/cpu.json so a one-shot board and a
// restarted one see the same history: per unit, the CPU reading when it last did real work. The actual idle rule
// and CPU reading live in src/cpu.ts, shared with the agent runner (src/commands/agent.ts) so it can track its own
// baseline — from the moment it spawns, not from whenever a board first happens to look — without importing this file.
export { cpuTicks, idleFor } from "../cpu.js";

const cpuFile = () => join(qdir(), "cpu.json");
function idleMinutes(): number {
  const v = Number(getPath(loadConfig().cfg, "ui.board_idle_min") ?? IDLE_MIN);
  return v > 0 ? v : IDLE_MIN;
}

/** Whether an ended registry row is still inside the board retention window. */
export function endedAgentRetained(at: number, end: number | undefined, now: number, hours: number): boolean {
  return now - (end ?? at) <= hours * 3_600_000;
}

/** The configured age after which ended agent rows leave board snapshots. */
export function retentionHours(): number {
  const v = Number(getPath(loadConfig().cfg, "ui.board_retention_hours") ?? RETENTION_H);
  return Number.isFinite(v) && v > 0 ? v : RETENTION_H;
}

/** Units (state-file basenames, sans ".json") whose run hasn't ended: not an ok/fail/killed status, and the
 *  runner's pid still alive. Ignores `workspaces`/the process table entirely — a workspace-filtered or
 *  table-less call must still protect every other still-running agent's CPU baseline from being pruned. */
function liveAgentUnits(dir: string, files: string[]): Set<string> {
  const out = new Set<string>();
  for (const f of files) {
    try {
      const s = JSON.parse(read(join(dir, f))) as Record<string, unknown>;
      const ended = s.status === "ok" || s.status === "fail" || s.status === "killed";
      if (!ended && alive(Number(s.pid))) out.add(f.slice(0, -5));
    } catch { /* torn or foreign file: not live */ }
  }
  return out;
}

function agents(table: Table | undefined, now: number, workspaces?: string[]): Agent[] {
  const d = join(stateDir(), "agents"), out: Agent[] = [], cpu: CpuBase = (() => { try { return JSON.parse(read(cpuFile())) as CpuBase; } catch { return {}; } })();
  let idleMin: number | undefined, files: string[] = [], dirOk = true;
  const retainHours = retentionHours();
  try { files = readdirSync(d).filter((f) => f.endsWith(".json")); } catch { dirOk = false; }
  const runs: [string, Record<string, unknown>][] = [], starts = new Map<string, number[]>();
  for (const f of files) {
    try {
      const s = JSON.parse(read(join(d, f))) as Record<string, unknown>, prefix = String(s.prefix ?? "");
      if (workspaces && !workspaces.includes(workspaceOfPrefix(prefix) ?? "")) continue;
      runs.push([f, s]);
      starts.set(prefix, [...(starts.get(prefix) ?? []), Date.parse(String(s.at))]);
    } catch { /* torn or foreign file */ }
  }
  let notices: Ev[] | undefined;
  for (const [f, s] of runs) {
    const pid = Number(s.pid), at = Date.parse(String(s.at));
    const prefix = String(s.prefix ?? "");
    const parsedEnd = s.end ? Date.parse(String(s.end)) : undefined;
    let end = parsedEnd !== undefined && Number.isFinite(parsedEnd) ? parsedEnd : undefined;
    let st: Agent["state"] = s.status === "ok" && killedRc(Number(s.rc)) ? "killed"
      : s.status === "ok" || s.status === "fail" || s.status === "killed" ? s.status
        : alive(pid) ? "running" : "died";
    if (st === "running" || st === "died") {
      const ended = endedRun(prefix, at, Math.min(...(starts.get(prefix) ?? []).filter((t) => t > at)), st === "died", notices ??= readLog());
      if (ended) {
        st = ended.status; end = ended.end;
        if (ended.rc !== undefined) s.rc = ended.rc;
        if (ended.reason) s.reason = ended.reason;
      }
    }
    const a: Agent = { unit: f.slice(0, -5), title: String(s.title ?? ""), agent: String(s.agent ?? "?"), model: typeof s.model === "string" ? s.model : modelOf(prefix, f.slice(0, -5)), prefix, startedAt: at,
      host: s.host as string | undefined, workspace: workspaceOfPrefix(prefix), pid, issue: basename(dirname(prefix)), label: basename(prefix), state: st,
      secs: Math.max(0, Math.round(((end ?? now) - at) / 1000)), age: Math.max(0, Math.round((now - (end ?? at)) / 1000)), cap: typeof s.cap === "number" ? s.cap : undefined };
    if (typeof s.role === "string") a.role = s.role;
    if (typeof s.herdrState === "string") a.herdrState = s.herdrState;
    if (s.rc !== undefined) a.rc = Number(s.rc);
    const mt = s.meter as Record<string, unknown> | undefined;
    if (mt && typeof mt.turns === "number") {
      a.meter = { turns: mt.turns, ...(typeof mt.tokens === "number" ? { tokens: mt.tokens } : {}), ...(typeof mt.context === "number" ? { context: mt.context } : {}) };
      const w = Array.isArray(mt.warnings) ? mt.warnings : [];
      if (w.length) a.warning = String(w[w.length - 1]);
    }
    if (st === "fail") { const r = typeof s.reason === "string" ? s.reason : reasonOf(prefix, a.unit, at, end); if (r) a.reason = r; }
    if (st === "running") {
      if (table) {
        a.mem = treeMem(pid, table);
        // The agent's own child tree (src/cpu.ts): the runner's own work (watchdog, samplers, progress ticks)
        // must not count as the agent working. Older runs recorded no childPid: fall back to the runner's pid.
        const cpuPid = typeof s.childPid === "number" ? s.childPid : pid;
        const ticks = treeCpuTicks(cpuPid, table);
        if (ticks === undefined) a.idleUnknown = true;
        else {
          // Seed from whichever baseline is later: the runner's own (from spawn, or its 5-minute samples — it
          // belongs to this run only if its pid matches `cpuPid`), or this board's own cpu.json entry for the unit.
          const runnerBase = s.cpuBase as RunnerCpuBase | undefined;
          if (runnerBase && typeof runnerBase === "object" && runnerBase.pid === cpuPid) {
            const existing = cpu[a.unit];
            if (!existing || runnerBase.at > existing.at) cpu[a.unit] = { ticks: runnerBase.ticks, at: runnerBase.at };
          }
          const i = idleFor(cpu, a.unit, ticks, now, idleMin ??= idleMinutes());
          if (i) { a.state = "idle"; a.idleSecs = i; }
        }
      }
      a.activity = activity(tail(`${prefix}.log`))?.replace(/\s+/g, " ").replace(homedir(), "~").slice(0, 60);
    }
    if (st !== "running" && st !== "idle" && !endedAgentRetained(at, end, now, retainHours)) continue;
    out.push(a);
  }
  if (dirOk) { // delete only baselines of units whose run ended, or whose state file is gone
    const keep = liveAgentUnits(d, files);
    for (const u of Object.keys(cpu)) if (!keep.has(u)) delete cpu[u];
    const text = JSON.stringify(cpu);
    if (text !== read(cpuFile())) { try { mkdirSync(qdir(), { recursive: true }); writeAtomic(cpuFile(), text); } catch { /* best effort */ } }
  }
  const rank = { running: 0, idle: 1, died: 1, killed: 2, fail: 2, ok: 3 };
  return out.sort((x, y) => rank[x.state] - rank[y.state] || y.secs - x.secs);
}

/** Agent rows with the same CPU-idle reading the board uses. */
export async function progressAgentRows(now = Date.now(), workspaces?: string[]): Promise<Agent[]> {
  return agents(await processTableAsync(), now, workspaces);
}

const field = (t: string, k: string) => new RegExp(`${k}=(\\S+)`).exec(t)?.[1] ?? "";

/** The conductor's registration record for `pane`/`kind` in `ws`, if it has one. */
const registrationOf = (ws: string, pane: string, kind: "herdr" | "id"): string | undefined =>
  read(join(ws, ".orquestra", ".conductors", registrationFile(pane, kind))).trim() || undefined;

const roundsCache = new Map<string, { sig: string; x: Metrics | undefined }>();
function cachedRounds(ws: string, id: string, max: number): Metrics | undefined {
  const key = `${ws}\0${id}\0${max}`, sig = roundsSig(ws, id), hit = roundsCache.get(key);
  if (hit && hit.sig === sig) return hit.x;
  const x = collectRounds(ws, id, max);
  roundsCache.set(key, { sig, x });
  return x;
}

async function conductors(wss: string[]): Promise<Conductor[]> {
  const by = new Map<string, Conductor & { at: number; record: string; ws: string; takeoverable: boolean }>();
  for (const ws of wss) {
    const O = join(ws, ".orquestra");
    const max = Number((() => { try { return getPath(loadConfig(ws).cfg, "policy.max_rounds"); } catch { return undefined; } })() ?? 2);
    for (const id of existsSync(O) ? readdirSync(O).filter((x) => !x.startsWith(".")) : []) {
      const t = read(join(O, id, "owner")).trim();
      if (!t) continue;
      const who = field(t, "pane"), at = Date.parse(field(t, "at")) || 0;
      const c = by.get(who) ?? { id: who, kind: field(t, "kind") || "herdr", account: accountLabel(t), alive: false, issues: [],
        at, name: nameOf(t), record: t, ws, takeoverable: false };
      if (!c.name) c.name = nameOf(t);
      // The freshest owner record across this conductor's issues decides liveness (src/lease.ts's `pickRecord`
      // picks the later of that and the registration itself) — one renewal of either covers every issue.
      if (at >= c.at) { c.at = at; c.record = t; c.ws = ws; }
      try {
        const x = cachedRounds(ws, id, max);
        if (x) (c.rounds ??= {})[id] = { rounds: x.rounds, max: x.max, level: x.level };
      } catch { /* unreadable issue folder: no marker */ }
      c.issues.push(id);
      by.set(who, c);
    }
  }
  const out = [...by.values()];
  // One `herdr workspace list` per refresh, shared by every conductor (not 2 spawns each), off the event
  // loop (execFile, not spawnSync) so a slow/busy herdr daemon delays only this redraw, never key handling.
  const names = out.some((c) => c.kind === "herdr") ? await herdrNamesAsync(out.filter((c) => c.kind === "herdr").map((c) => c.id)) : new Map<string, string>();
  await Promise.all(out.map(async (c) => {
    const v = await evaluateAsync(c.record, registrationOf(c.ws, c.id, c.kind as "herdr" | "id"));
    c.alive = v.liveness === "alive";
    c.takeoverable = v.takeoverable;
    if (v.liveness === "unknown") c.unknown = true;
    // Alive herdr conductor: the workspace's current label (the user may have renamed it since the claim).
    if (c.alive && c.kind === "herdr") c.name = names.get(c.id) || c.name;
  }));
  // Anyone whose claim can't be taken over yet: alive, and unknown (no proof either way, but not past the TTL).
  return out.filter((c) => !c.takeoverable).map(({ at: _, record: _record, ws: _ws, takeoverable: _tk, ...c }) => ({ ...c, issues: c.issues.sort() }));
}

// Quota: the board never waits for the network. A stale cache starts `orq board --collect-quota` detached.
const qdir = () => join(stateDir(), "board");
const qfile = () => join(qdir(), "quota.txt");

export function parseQuota(text: string): Quota[] {
  return text.split(/\r?\n/).flatMap((l) => {
    const r = /^(\S+) 5h=(\S+) week=(\S+)(?: reset5h=(\d+))?(?: resetweek=(\d+))?(?: span5h=\d+)?(?: spanweek=\d+)?(?: asof=\d+)?(?: \[(.*)\])?/.exec(l.trim());
    return r ? [{ name: r[1], five: r[2], week: r[3], ...(r[4] ? { reset5h: Number(r[4]) } : {}),
      ...(r[5] ? { resetWeek: Number(r[5]) } : {}), ...(r[6] ? { note: r[6] } : {}) }] : [];
  });
}

/** Quota names some agent with a role draws on (its `quota` list, or its own name; claude with no list, every Claude
 *  account), or undefined when no agent is configured; a line outside it (an account no agent uses, an agent with
 *  `roles = []` and in no [roles.*] section) is shown as off. */
export function quotaInUse(cfg: Obj, accounts: () => string[] = () => claudeAccounts().map((a) => a.name)): Set<string> | undefined {
  const agentsCfg = cfg.agents;
  if (!agentsCfg || typeof agentsCfg !== "object" || !Object.keys(agentsCfg).length) return undefined;
  const inRoles = new Set(Object.values((cfg.roles ?? {}) as Record<string, Obj>)
    .flatMap((r) => [r?.agent, ...[r?.fallback, r?.pool].flatMap((x) => (Array.isArray(x) ? x : []))]).filter(Boolean).map(String));
  const used = new Set<string>();
  for (const [name, a] of Object.entries(agentsCfg as Record<string, { roles?: unknown; quota?: unknown }>)) {
    if (Array.isArray(a?.roles) && !a.roles.length && !inRoles.has(name)) continue;
    used.add(name);
    if (Array.isArray(a?.quota)) for (const q of a.quota) used.add(String(q));
    else if (name === "claude") for (const q of accounts()) used.add(q);
  }
  return used;
}

export function quota(now: number, cachedOnly = false): Snapshot["quota"] {
  let age: number | undefined;
  try { age = now - statSync(qfile()).mtimeMs; } catch { /* never collected */ }
  if (!cachedOnly && (age === undefined || age > QTTL)) startCollect();
  const used = quotaInUse(loadConfig().cfg);
  return { lines: parseQuota(read(qfile())).map((q) => (used && !used.has(q.name.split("/")[0]) ? { ...q, off: true } : q)), age };
}

/** A collector still running from this pid file: its pid is alive and the file is younger than QTTL. A collection
 *  takes seconds, so an older file is a pid from before a reboot (now reused, maybe by another user's process) or a
 *  hung collector, and either way a new one starts. */
export function collecting(lock: string, now = Date.now()): boolean {
  let at: number;
  try { at = statSync(lock).mtimeMs; } catch { return false; }
  return now - at < QTTL && alive(Number(read(lock)));
}

function startCollect(): void {
  const lock = join(qdir(), "quota.pid");
  if (collecting(lock)) return;
  mkdirSync(qdir(), { recursive: true });
  const c = spawn(process.execPath, [CLI, "board", "--collect-quota"], { detached: true, stdio: "ignore" });
  if (c.pid) writeAtomic(lock, String(c.pid));
  c.unref();
}

async function collectQuota(): Promise<number> {
  const lines = await collect((getPath(loadConfig().cfg, "quota") ?? {}) as Record<string, Source>);
  writeAtomic(qfile(), lines.join("\n") + "\n");
  return 0;
}

// CI: the same never-block-the-board rule as quota — a stale cache starts `orq board --collect-ci -w <ws>...`
// detached, reusing this same timer instead of a new one; the board itself only ever reads the cache file.
// Exported so `orq inbox --wait` (no board running) can start the very same collector instead of its own copy.
export function startCollectCi(wss: string[]): void {
  const lock = join(qdir(), "ci.pid");
  if (collecting(lock)) return;
  mkdirSync(qdir(), { recursive: true });
  const c = spawn(process.execPath, [CLI, "board", ...wss.flatMap((w) => ["-w", w]), "--collect-ci"],
    { detached: true, stdio: "ignore" });
  if (c.pid) writeAtomic(lock, String(c.pid));
  c.unref();
}

// Age per requested workspace, not the shared cache file's mtime: ci.json holds every workspace's entries and
// collectCi() rewrites the whole file on every run, so one workspace's collection would otherwise renew the
// mtime for all of them and starve a second workspace that was never actually collected. collectedAt() reads a
// per-workspace marker that collectCi() writes even when it finds zero entries (no open PR on a matching
// worktree) — without it, a workspace with nothing to collect would look permanently stale (entries' own `at`
// would never exist for it) and the board would relaunch the collector every redraw forever.
function ci(wss: string[], now: number): Snapshot["ci"] {
  const entries = loadCiCache().filter((e) => wss.includes(e.ws));
  const ages = wss.map((w) => { const at = collectedAt(w); return at === undefined ? undefined : now - at; });
  const age = ages.some((a) => a === undefined) ? undefined : Math.max(...(ages as number[]));
  if (age === undefined || age > QTTL) startCollectCi(wss);
  return { entries, age };
}

// Inbox: cheap to compute (local files, no network) but still one JSON read per event, so a live board redrawing
// every second skips it when nothing in <state>/inbox/ changed since the last redraw (inboxSignature(): a stat of
// the directory, never an event's own contents). effectiveOwner() also resolves each event's claim/handoff files,
// which inboxSignature() doesn't cover (that would mean a signature over every issue's owner/handoff file, not just
// one directory stat) — a 15s time-based expiry on top catches a takeover or handoff instead, at the cost of up to
// 15s of showing the previous owner.
let inboxCache: { sig: string; at: number; result: OwnerSummary[] } | undefined;
// Exported only so a test can exercise the 15s expiry directly (via a patched Date.now), without driving the
// whole board through two full redraws a real 15s apart.
export function inboxSummary(wss: string[]): OwnerSummary[] {
  const sig = `${inboxSignature()}|${wss.join(",")}`, now = Date.now();
  if (inboxCache?.sig === sig && now - inboxCache.at < 15_000) return inboxCache.result;
  const result = summarizeByOwner(wss);
  inboxCache = { sig, at: now, result };
  return result;
}

// Detached (stdio: "ignore"): collectCi()'s default notice (console.log) would otherwise vanish into /dev/null,
// so a non-herdr conductor's "CI failed" line is appended to a log file instead.
function collectCiAll(wss: string[]): number {
  mkdirSync(qdir(), { recursive: true });
  const notice = (l: string) => appendFileSync(join(qdir(), "ci.log"), `${l}\n`);
  for (const ws of wss) {
    try { collectCi(ws, { notice }); } catch (e) { notice(`${new Date().toISOString()} collect ${ws}: ${(e as Error).message}`); }
  }
  return 0;
}

let sb: { at: number; ws: string; rows: Row[] } | undefined;
function scoreboard(ws: string, now: number): Row[] {
  if (!sb || sb.ws !== ws || now - sb.at > 60_000) {
    let r: Row[] = [];
    try { r = rows(collectRuns(ws, 7), loadConfig(ws).cfg); } catch { /* unreadable history */ }
    sb = { at: now, ws, rows: r };
  }
  return sb.rows;
}

export async function snapshot(wss: string[], table?: Table): Promise<Snapshot> {
  const now = Date.now(), q = lockStatus("verify");
  const configs = new Map<string, Obj>();
  const configFor = (workspace?: string) => {
    const key = workspace ?? "";
    if (!configs.has(key)) configs.set(key, workspace ? loadConfig(workspace).cfg : loadConfig().cfg);
    return configs.get(key)!;
  };
  const folders = frontFolders(wss);
  const plans = folders.flatMap(({ workspace, name }) => {
    const file = join(workspace, ".orquestra", name, "plan.md");
    return existsSync(file) ? [{ workspace, name, plan: parsePlan(read(file)) }] : [];
  });
  const issueRounds = folders.flatMap(({ workspace, name }) => {
    const max = Number(getPath(configFor(workspace), "policy.max_rounds") ?? 2), metrics = cachedRounds(workspace, name, max);
    return metrics ? [{ workspace, name, rounds: { rounds: metrics.rounds, max: metrics.max, level: metrics.level } }] : [];
  });
  const [owners, fronts] = await Promise.all([conductors(wss), frontReviews(folders)]);
  const item = (e: { label: string; pid: number; at: number }): QItem =>
    ({ label: e.label, pid: e.pid, secs: Math.round((now - e.at) / 1000), ...(table ? { mem: treeMem(e.pid, table) } : {}) });
  const blocks = loadBlocks();
  const agentRows = agents(table, now), allProgress = collectProgress(undefined, agentRows as ProgressAgent[], now, retentionHours());
  const progress = [...collectProgress(wss, [], now, retentionHours()), ...allProgress.filter((p) => p.workspace && wss.includes(p.workspace))];
  const byUnit = new Map(allProgress.filter((p) => p.kind === "agent").map((p) => [p.unit, p]));
  return {
    at: new Date(now).toISOString(), mem: { used: totalmem() - freemem(), total: totalmem() }, workspaces: wss,
    queue: { holders: q.holders.map(item), waiters: q.waiters.map(item) }, agents: agentRows.map((a) => {
      const { prefix: _prefix, startedAt: _startedAt, role: _role, herdrState: _herdrState, ...visible } = a;
      const display = agentDisplayName(configFor(a.workspace), a.agent), p = byUnit.get(a.unit);
      return { ...visible, ...(display !== a.agent ? { display } : {}), ...(p ? { progress: p } : {}),
        ...(p && inactivityMs(now, p.activityAt) !== undefined ? { inactiveForMs: inactivityMs(now, p.activityAt) } : {}) };
    }),
    conductors: owners, plans, fronts, progress, issueRounds, quota: quota(now), ci: ci(wss, now), blocks, roster: roster(configFor(wss[0]), blocks), scoreboard: scoreboard(wss[0], now), notices: pendingNotices(readLog(), now),
    inbox: inboxSummary(wss),
  };
}

// --- render -----------------------------------------------------------------------------------------------------
const PAL: Record<string, string[]> = {
  gunmetal: ["25;27;29", "36;39;41", "230;232;234", "172;174;176", "139;142;145", "83;86;89", "160;187;215", "160;187;215", "214;180;110", "224;120;110"],
  chrome: ["220;222;224", "237;238;240", "29;32;34", "59;61;64", "83;85;88", "150;152;155", "59;88;118", "59;88;118", "150;105;30", "165;55;45"],
  lcd: ["8;18;12", "15;28;19", "127;234;133", "97;181;101", "91;141;93", "47;81;54", "127;234;133", "127;234;133", "214;220;110", "234;120;100"],
};
export const THEMES = ["gunmetal", "chrome", "lcd", "terminal"];
interface Ink { base: string; surf: string; ink: string; ink2: string; mut: string; rul: string; acc: string; ok: string; wrn: string; err: string; b: string; r: string }

function inks(theme: string, mode = colorMode()): Ink {
  const none = { base: "", surf: "", ink: "", ink2: "", mut: "", rul: "", acc: "", ok: "", wrn: "", err: "", b: "", r: "" };
  if (mode === "none") return none;
  const p = PAL[theme];
  if (!p || mode === "basic") return { ...none, base: "\x1b[0m", surf: "\x1b[0m", mut: "\x1b[2m", rul: "\x1b[2m", acc: "\x1b[36m",
    ok: "\x1b[32m", wrn: "\x1b[33m", err: "\x1b[31m", ink: "\x1b[22m", ink2: "\x1b[22m", b: "\x1b[1m", r: "\x1b[0m" };
  const fg = (i: number) => `\x1b[38;2;${p[i]}m`, base = `\x1b[48;2;${p[0]}m${fg(2)}`;
  return { base, surf: `\x1b[48;2;${p[1]}m${fg(2)}`, ink: fg(2), ink2: fg(3), mut: fg(4), rul: fg(5), acc: fg(6), ok: fg(7),
    wrn: fg(8), err: fg(9), b: "\x1b[1m", r: `\x1b[22m${base}` };
}

/** "412t 1.2M 180k ctx": turns, new tokens, context, as far as the agent reported them. */
export function meterText(x: NonNullable<Agent["meter"]>): string {
  return [`${x.turns}t`, x.tokens !== undefined ? kfmt(x.tokens) : "", x.context !== undefined ? `${kfmt(x.context)} ctx` : ""].filter(Boolean).join(" ");
}

export function dur(s: number): string {
  const p = (n: number) => String(Math.floor(n)).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${p(s % 60)}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${p(s % 3600 / 60)}m`;
  return `${Math.floor(s / 86400)}d${p(s % 86400 / 3600)}h`;
}
const when = (sec: number) => { const d = new Date(sec * 1000), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const gb = (b?: number) => (b ? `${(b / 2 ** 30).toFixed(1)} GB` : "-");
const fit = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s.padEnd(n));

/** Hours after which finished/dead agents leave the board (they stay in --json). */
export function hideHours(): number {
  const v = Number(getPath(loadConfig().cfg, "ui.board_hide_hours") ?? HIDE_H);
  return v > 0 ? v : HIDE_H;
}

export function render(s: Snapshot, theme: string, cols: number, mode = colorMode(), hideH = HIDE_H): string[] {
  const c = inks(theme, mode), W = Math.max(60, cols), out: string[] = [], now = Date.parse(s.at);
  const meter = (pct: number, n: number) => {
    const f = Math.min(n, Math.round(Math.max(0, pct) * n / 100)), k = pct >= 90 ? c.err : pct >= 70 ? c.wrn : c.ok;
    return `${c.rul}▕${k}${"█".repeat(f)}${c.rul}${"░".repeat(n - f)}▏${c.r}`;
  };
  const section = (name: string, sub: string) => {
    const t = ` ${name} ─ ${sub} `;
    out.push("", `${c.b}${c.ink} ${name}${c.r}${c.mut} ─ ${sub} ${c.rul}${"─".repeat(Math.max(0, W - t.length - 2))}${c.r}`);
  };
  const ws = s.workspaces.map((w) => w.replace(homedir(), "~")).join(" ");
  const left = ` ORQ  ${ws}`, right = `${theme} · ${new Date(s.at).toTimeString().slice(0, 8)} `;
  out.push(`${c.surf}${c.b}${c.acc} ORQ${c.b ? "\x1b[22m" : ""}${c.surf}${c.ink2}  ${ws}${" ".repeat(Math.max(1, W - left.length - right.length))}${c.mut}${right}`);
  const mp = Math.round(100 * s.mem.used / s.mem.total);
  out.push(` ${c.mut}MEM${c.r}  ${meter(mp, 24)} ${c.ink}${gb(s.mem.used)}${c.r} ${c.mut}/ ${gb(s.mem.total)}${c.r}`);

  // Red line(s) first: a failure the conductor may not know about is what a person must see before anything else.
  if (s.notices.length) {
    const ago = (at: number) => dur(Math.max(0, Math.round((new Date(s.at).getTime() - at) / 1000)));
    out.push(` ${c.err}${c.b}✗ ${`${s.notices.length} failure(s) the conductor may not know about`}${c.r}`);
    for (const n of s.notices.slice(0, 5)) {
      const what = n.line.replace(/^\[[^\]]+\] /, "").replace(/ answer: .*/, "");
      out.push(` ${c.err}  ${fit(n.issue ?? "-", 10)}${c.r} ${c.ink}${fit(what, Math.max(20, W - 44))}${c.r} ${c.err}${n.why === "undelivered" ? "not delivered" : "not acknowledged"}${c.r} ${c.mut}${ago(n.at)}${" ago"}${c.r}`);
    }
  }

  // Compact: unacked inbox events (done/CI/review, src/inbox.ts) per effective owner. Shown only when there is at
  // least one; the red notices line above and when it clears are unaffected.
  const inboxSummaryRows = s.inbox ?? [];
  if (inboxSummaryRows.length) {
    const total = inboxSummaryRows.reduce((n, o) => n + o.pending + o.delivered + o.consumed, 0);
    out.push(` ${c.wrn}${c.b}✉ ${`${total} inbox event(s) unacked`}${c.r}`);
    for (const o of inboxSummaryRows.slice(0, 5)) {
      const fail = o.newestFailure ? ` ${c.err}${fit(o.newestFailure.replace(/^\[[^\]]+\] /, "").replace(/ answer: .*/, ""), Math.max(10, W - 56))}${c.r}` : "";
      out.push(` ${c.wrn}  ${fit(o.owner || "(unclaimed)", 18)}${c.r} ${c.mut}${`pending ${o.pending} · delivered ${o.delivered} · consumed ${o.consumed}`}${c.r}${fail}`);
    }
  }

  section("TRANSPORT", "test queue");
  for (const h of s.queue.holders)
    out.push(` ${c.acc}▶ REC${c.r}  ${c.ink}${fit(h.label, 34)}${c.r} ${c.ok}${"running"}${c.r} ${c.ink}${dur(h.secs).padEnd(7)}${c.r} ${c.ink2}${gb(h.mem)}${c.r}`
      + (/^baseline\b/.test(h.label) ? `  ${c.wrn}${"full suite"}${c.r}` : ""));
  s.queue.waiters.forEach((w, i) => out.push(` ${c.mut}‖ ${String(i + 1).padStart(2, "0")}${c.r}   ${c.ink}${fit(w.label, 34)}${c.r} ${c.mut}${"waiting"} ${dur(w.secs)}${c.r}`));
  if (!s.queue.holders.length && !s.queue.waiters.length) out.push(` ${c.mut}${"empty"}${c.r}`);

  section("TRACKS", "agents");
  // A finished or dead agent stops being news after a while; running ones always show. age = since its end (a
  // died row's end is unknown: since its start).
  const old = (a: Agent) => a.state !== "running" && a.state !== "idle" && a.age > hideH * 3600;
  const shownAgents = s.agents.filter((a) => !old(a)), hidden = s.agents.length - shownAgents.length;
  shownAgents.forEach((a, i) => {
    const agentLabel = fit(a.display ?? a.agent, 11);
    const n = `${c.mut}${String(i + 1).padStart(2, "0")}${c.r}`, who = `${c.ink}${fit(a.issue, 9)}${c.r} ${c.ink2}${fit(a.label, 22)}${c.r} `
      + `${c.ink}${agentLabel}${c.r} ${c.mut}${fit(a.model ?? "default", 17)}${c.r} ${c.ink}${(a.state === "died" ? "?" : dur(a.secs)).padEnd(7)}${c.r}`; // died: when it stopped is unknown
    if (a.state === "running" || a.state === "idle") {
      const pct = a.cap && a.mem ? Math.round(100 * a.mem / a.cap) : 0, used = 1 + 2 + 2 + 10 + 23 + 12 + 17 + 1 + 8 + 6 + 1 + 7 + 1;
      const idle = a.state === "idle", mark = idle ? `${c.wrn}◌` : `${c.acc}●`;
      const warn = !idle && a.secs > 3 * 3600 ? ` ${c.err}⚠ ${"for"} ${dur(a.secs)}${c.r}` : "";
      const naTag = !idle && a.idleUnknown ? `${"idle n/a"} · ` : "";
      const mt = a.meter ? `${meterText(a.meter)} · ` : "", room = Math.max(0, W - used - 2 - mt.length - naTag.length);
      const quiet = a.inactiveForMs !== undefined ? ` · no activity ${dur(Math.floor(a.inactiveForMs / 1000))}` : "";
      const what = idle ? `${c.wrn}${"idle"} ${dur(a.idleSecs ?? 0)}` : `${naTag}${fit(a.activity ?? "", room).trimEnd()}${quiet}`;
      out.push(` ${mark}${c.r} ${n}  ${who} ${meter(pct, 4)} ${c.ink2}${gb(a.mem).padEnd(6)}${c.r} ${c.ink2}${mt}${c.r}${c.mut}${what}${c.r}${warn}`);
      if (a.warning) out.push(`       ${c.wrn}⚠ ${fit(a.warning, Math.max(0, W - 9))}${c.r}`);
    } else if (a.state === "died")
      out.push(` ${c.err}●${c.r} ${n}  ${who} ${c.err}${"runner gone without finishing"}${c.r}`);
    else out.push(` ${a.state === "ok" ? c.ok : c.err}${a.state === "ok" ? "✓" : "✗"}${c.r} ${n}  ${c.mut}${a.issue.padEnd(9).slice(0, 9)} ${fit(a.label, 22)} ${agentLabel} ${fit(a.model ?? "default", 17)} ${dur(a.secs).padEnd(7)} ${a.state}${a.reason ? ` ${a.reason}` : ""}${a.rc === undefined ? " rc=?" : a.rc ? ` rc=${a.rc}` : ""}${a.meter ? `  ${meterText(a.meter)}` : ""}${a.warning ? ` ⚠` : ""}${c.r}`);
  });
  if (!shownAgents.length) out.push(` ${c.mut}${"none"}${c.r}`);
  if (hidden) out.push(` ${c.mut}${`+${hidden} older finished hidden`}${c.r}`);

  section("MASTER", "conductors");
  for (const k of s.conductors)
    out.push(` ${k.unknown ? `${c.wrn}◌` : `${c.ok}●`}${c.r} ${c.mut}${fit(k.name || k.id, 22)}${c.r} ${c.ink2}${fit(k.account || "-", 14)}${c.r} ${c.ink}${k.issues.map((i) => (k.rounds?.[i] ? `${i} ${mark(k.rounds[i])}` : i)).join("  ")}${c.r}${k.unknown ? ` ${c.wrn}unknown${c.r}` : ""}`);
  if (!s.conductors.length) out.push(` ${c.mut}${"no claimed issues"}${c.r}`);

  section("PLANS", "fronts and pending decisions");
  for (const p of s.plans ?? []) {
    const pending = p.plan.decisions.filter((d) => d.pending);
    out.push(` ${c.ink}${fit(p.name, 14)}${c.r} ${c.mut}${p.plan.fronts.map((f) => `${f.done ? "✓" : "○"} ${f.name}`).join("  ") || "no fronts"}${c.r}`);
    out.push(`   ${pending.length ? c.wrn : c.mut}${`${pending.length} pending decision(s)`}${pending.length ? `: ${fit(pending.map((d) => d.text).join("; "), Math.max(20, W - 32))}` : ""}${c.r}`);
  }
  if (!(s.plans ?? []).length) out.push(` ${c.mut}${"no plans"}${c.r}`);
  const unreviewed = (s.fronts ?? []).filter((f) => f.unreviewed);
  const shownUnreviewed = unreviewed.length > UNREVIEWED_LINES ? unreviewed.slice(0, UNREVIEWED_LINES - 1) : unreviewed;
  for (const f of shownUnreviewed) {
    const label = `${f.name} · ${basename(f.worktree)}`;
    out.push(` ${c.wrn}${"unreviewed"}${c.r} ${c.ink}${fit(label, Math.max(20, W - 24)).trimEnd()}${c.r}`);
  }
  if (unreviewed.length > shownUnreviewed.length) {
    const more = unreviewed.length - shownUnreviewed.length, issues = new Set(unreviewed.slice(shownUnreviewed.length).map((f) => f.name)).size;
    out.push(` ${c.wrn}${`+${more} more unreviewed`}${c.r} ${c.mut}${`in ${issues} issue(s) · orq dash lists them`}${c.r}`);
  }

  section("MONITOR", "CI/CD");
  const ciMark: Record<CiEntry["state"], string> = { passed: `${c.ok}✓`, failed: `${c.err}✗`, running: `${c.acc}●`, queued: `${c.mut}‖`, none: `${c.mut}·` };
  for (const e of s.ci.entries) {
    const reviewMark = W >= 72 && e.bot?.sha === e.sha ? " R" : "";
    out.push(` ${ciMark[e.state]}${c.r} ${c.ink}${fit(e.issue, 10)}${c.r} ${c.ink2}${fit(e.repo, 14)}${c.r} ${c.mut}${fit(e.branch, 24)}${c.r} ${c.ink}${(e.pr ? `#${e.pr}` : "-").padEnd(6)}${c.r} ${c.ink2}${e.state}${reviewMark}${c.r}`);
  }
  if (!s.ci.entries.length) out.push(` ${c.mut}${s.ci.age === undefined ? "collecting..." : "no issue worktree has an open PR"}${c.r}`);

  section("MIXER", "quota");
  const win = (v: string, tag: string) => {
    const n = /^(\d+)%?$/.exec(v)?.[1];
    return n !== undefined ? `${c.mut}${tag.padEnd(3)}${c.r} ${meter(Number(n), 6)} ${c.ink}${n.padStart(3)}%${c.r}`
      : `${c.mut}${tag.padEnd(3)} ${" ".repeat(8)} ${v.padStart(3)} ${c.r}`;
  };
  // Per-model rows (`<agent>/<model>`) fold into their agent's row unless one is near its limit.
  const pctOf = (v: string) => Number(/^(\d+)%?$/.exec(v)?.[1] ?? 0), on = s.quota.lines.filter((q) => !q.off);
  const folded = on.filter((q) => q.name.includes("/") && on.some((p) => p.name === q.name.split("/")[0]) && Math.max(pctOf(q.five), pctOf(q.week)) < 70);
  const shown = on.filter((q) => !folded.includes(q) && (q.five !== "-" || q.week !== "-")), idle = on.filter((q) => !folded.includes(q) && !shown.includes(q));
  const cw = 21, per = Math.max(1, Math.floor((W - 1) / cw));
  for (let i = 0; i < shown.length; i += per) {
    const g = shown.slice(i, i + per);
    if (i) out.push("");
    out.push(" " + g.map((q) => `${c.b}${c.ink2}${fit(q.name.slice(0, cw - 2), cw)}${c.r}`).join(""));
    out.push(" " + g.map((q) => win(q.five, "5h") + "    ").join(""));
    out.push(" " + g.map((q) => win(q.week, "wk") + "    ").join(""));
  }
  if (folded.length) out.push(` ${c.mut}${`+${folded.length} per-model rows below 70%`}: ${[...new Set(folded.map((q) => q.name.split("/")[0]))].join(" ")}${c.r}`);
  if (idle.length) out.push(` ${c.mut}${"no quota collector"}: ${idle.map((q) => q.name).join(" ")}${c.r}`);
  const off = s.quota.lines.filter((q) => q.off);
  if (off.length) out.push(` ${c.mut}${"off (no agent uses it)"}: ${off.map((q) => q.name).join(" ")}${c.r}`);
  const blocks = Object.entries(s.blocks).sort();
  for (const [k, b] of blocks)
    out.push(` ${c.wrn}■${c.r} ${c.ink}${k.padEnd(14)}${c.r} ${c.mut}${"blocked until"} ${when(b.until)}  ${b.reason ?? ""}${c.r}`);
  out.push(s.quota.age === undefined ? ` ${c.mut}${"collecting..."}${c.r}`
    : ` ${c.mut}${dur(Math.round(s.quota.age / 1000))} ${"ago"}${c.r}`);

  section("CHARTS", `${"scoreboard, 7 days"} · ${s.workspaces[0] ?? "-"}`);
  const top = [...s.scoreboard].sort((a, b) => b.n - a.n).slice(0, 8);
  if (top.length) out.push(` ${c.mut}${"role".padEnd(7)} ${"agent".padEnd(12)} ${"model".padEnd(20)} ${"n".padStart(4)} ${"ok%".padStart(5)} ${"approved%".padStart(10)} ${"min".padStart(6)}${c.r}`);
  for (const x of top)
    out.push(` ${c.ink2}${x.role.padEnd(7)}${c.r} ${c.ink}${fit(x.display ?? x.agent, 12)}${c.r} ${c.mut}${fit(x.model, 20)}${c.r} ${c.ink}${String(x.n).padStart(4)} ${String(x.ok).padStart(5)} ${(x.approved === null ? "-" : `${x.approved}%`).padStart(10)} ${String(x.min ?? "-").padStart(6)}${c.r}`);
  if (!top.length) out.push(` ${c.mut}${"no runs yet"}${c.r}`);

  out.push("", `${c.rul}${"─".repeat(W - 2)}${c.r}`, ` ${c.mut}${"q quit · r quota · t theme"}${c.r}`);
  return out;
}

// --- command ----------------------------------------------------------------------------------------------------
/** Resolves the same workspace scope used by the live board. */
export function boardScope(workspaces: string[], implicit = workspaces.length === 0): string[] {
  const out = [...workspaces];
  if (!out.length) out.push(resolve((getPath(loadConfig().cfg, "_workspace") as string | null) ?? process.cwd()));
  if (implicit) for (const a of agentStateWorkspaces())
    if (!["ok", "fail", "killed"].includes(a.status ?? "") && alive(a.pid) && !out.includes(a.workspace)) out.push(a.workspace);
  return out;
}

export async function board(argv: string[]): Promise<number> {
  const wss: string[] = [];
  let once = false, json = false, line = false, interval = 3;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-w") wss.push(resolve(expand(argv[++i] ?? ".")));
    else if (a === "--once") once = true; else if (a === "--json") json = true; else if (a === "--line") line = true;
    else if (a === "--interval") interval = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--collect-quota") return collectQuota();
    else if (a === "--collect-ci") return collectCiAll(wss);
    else if (a === "-h" || a === "--help") { console.log(USAGE); return 0; }
    else { console.error(USAGE); return 2; }
  }
  const cfg = () => loadConfig().cfg;
  const implicit = !wss.length;
  if (implicit) wss.push(resolve((getPath(cfg(), "_workspace") as string | null) ?? process.cwd()));
  const scope = () => boardScope(wss, implicit);
  if (line) {
    try {
      const now = Date.now(), waiters = lockStatus("verify").waiters.length;
      const running = agents(undefined, now, implicit ? undefined : wss).filter((a) => a.state === "running").length;
      const cachedQuota = quota(now, true);
      const quotaLine = cachedQuota.lines.filter((q) => !q.off && (q.five !== "-" || q.week !== "-"))
        .map((q) => `${q.name} ${q.five}/${q.week}`).join(" ") || "-";
      const unreviewed = (await frontReviews(frontFolders(scope()))).filter((f) => f.unreviewed).length;
      const reviewLine = unreviewed ? ` · ${`unreviewed ${unreviewed}`}` : "";
      console.log(`q ${waiters} · run ${running} · ${quotaLine}${reviewLine}`);
    } catch { console.log("q - · run - · quota -"); }
    return 0;
  }
  let theme = process.env.ORQ_THEME || String(getPath(cfg(), "ui.theme") ?? "gunmetal");
  if (!THEMES.includes(theme)) theme = "gunmetal";

  // One-shot render: a workspace never collected is collected now, else it would only ever show "collecting...".
  if (!json && (once || !process.stdout.isTTY)) { const miss = scope().filter((w) => collectedAt(w) === undefined); if (miss.length) collectCiAll(miss); }
  if (json) { console.log(JSON.stringify(await snapshot(scope(), await processTableAsync()), null, 2)); return 0; }
  const tty = Boolean(process.stdout.isTTY);
  if (once || !tty) {
    const lines = render(await snapshot(scope(), await processTableAsync()), theme, process.stdout.columns ?? 100, colorMode(), hideHours());
    const c = inks(theme);
    process.stdout.write(lines.map((l) => c.base + l + (c.base ? "\x1b[K" : "")).join("\n") + (c.base ? "\x1b[0m" : "") + "\n");
    return 0;
  }

  // Live: draw at once with the last process table; a new one is sampled in the background (PowerShell takes
  // seconds on Windows) and triggers a redraw when it lands. Nothing here ever blocks the loop.
  let table: Table | undefined, sampling = false, drawing = false, again = false;
  const out = process.stdout, inp = process.stdin;
  const draw = async () => {
    if (drawing) { again = true; return; }
    drawing = true;
    try {
      const c = inks(theme), lines = render(await snapshot(scope(), table), theme, out.columns ?? 100, colorMode(), hideHours());
      out.write(`${c.base}\x1b[H` + lines.map((l) => c.base + l + "\x1b[K").join("\n") + `${c.base}\x1b[J`);
    } finally { drawing = false; }
    if (again) { again = false; void draw(); }
  };
  const sample = () => {
    if (sampling) return;
    sampling = true;
    processTableAsync().then((t) => { table = t; sampling = false; void draw(); });
  };
  out.write("\x1b[?1049h\x1b[?25l\x1b[2J");
  return new Promise<number>((res) => {
    const timer = setInterval(() => { sample(); void draw(); }, interval * 1000);
    const quit = () => {
      clearInterval(timer);
      out.off("resize", onResize);
      if (inp.isTTY) inp.setRawMode(false);
      inp.pause();
      out.write("\x1b[0m\x1b[?25h\x1b[?1049l");
      res(0);
    };
    const onResize = () => { out.write("\x1b[2J"); void draw(); };
    out.on("resize", onResize);
    process.once("SIGINT", quit); process.once("SIGTERM", quit);
    if (inp.isTTY) {
      inp.setRawMode(true); inp.setEncoding("utf8"); inp.resume();
      inp.on("data", (k: string) => {
        if (k === "q" || k === "\x03" || k === "\x1b") return quit();
        if (k === "r") rmSync(qfile(), { force: true });
        else if (k === "t") {
          theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
          try { setValue("ui", "theme", theme); } catch { /* idem */ }
        } else return;
        out.write("\x1b[0m\x1b[2J"); void draw();
      });
    }
    sample(); void draw();
  });
}
