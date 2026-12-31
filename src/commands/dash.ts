/** Serves a read only local web view of the board snapshot. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, type ChildProcess } from "../spawn.js";
import type { Snapshot } from "./board.js";
import type { Quota } from "./board.js";
import type { RosterEntry } from "../enabled.js";
import { boardScope, retentionHours, snapshot } from "./board.js";
import { FORMATS } from "../agents.js";
import { stateDir } from "../paths.js";
import { readPane } from "./agent.js";
import { ANSWER_MAX_BYTES, answerFile, assembleIssues } from "../issues.js";
import { alive } from "../lock.js";
import { field } from "../lease.js";
import { recordPick } from "./pick.js";
import { campSceneSvg, campSpriteSymbols, faviconDataUri, mascotSvgs } from "./dash-art.js";
import { DASH_FONT } from "./dash-font.js";
import { inboxSignature, listUnacked, type Listed } from "../inbox.js";

export const USAGE = "orq dash [-w <workspace>]... [--port N] [--host 127.0.0.1] [--open] [--read-only]   local web dashboard";
const DEFAULT_PORT = 4747;
const ACTION_MAX_BYTES = 16 * 1024;
const FOLLOWUP_MAX_BYTES = 8 * 1024;
const STARTUP_OUTPUT_BYTES = 4 * 1024;
const STARTUP_WAIT_MS = 3000;
/** `orq agent stop` waits up to 20 s by itself; the dashboard answers "pending" a little later. */
const STOP_WAIT_MS = 25_000;
const PREVIEW_TTL_MS = 5 * 60_000;
const WORK_ACTIONS = ["verify", "review.repick", "agent.resume", "agent.stop"];
const TAIL_MAX_BYTES = 256 * 1024;
const TAIL_RENDER_MAX = 256 * 1024;

/**
 * Quota level from a reading string ("82%", "-", "?"): same thresholds as the TUI board's meter.
 * Shared verbatim with the page's inline script via `${quotaLevel}` — keep it self-contained (no outer references).
 */
export function quotaLevel(pct: string): "ok" | "warn" | "over" | "unknown" {
  const n = /^(\d+)%?$/.exec(pct)?.[1];
  if (n === undefined) return "unknown";
  const v = Number(n);
  return v >= 90 ? "over" : v >= 70 ? "warn" : "ok";
}

/** Mascot pose from the header's headline numbers. Also embedded in the page via `${posture}`. */
export function posture(x: { runningAgents: number; redCi: number; failedAgents: number; tightest: ReturnType<typeof quotaLevel> }): "running" | "idle" | "alert" {
  if (x.redCi > 0 || x.failedAgents > 0 || x.tightest === "over") return "alert";
  return x.runningAgents > 0 ? "running" : "idle";
}

/** Splits board agents into live ones (running/idle) and those that ended within `recentSecs`; older ended runs are
 *  dropped. Also embedded in the page via `${splitAgents}` — keep it self-contained. */
export function splitAgents<T extends { state: string; age?: number }>(list: T[], recentSecs = 86400): { live: T[]; ended: T[] } {
  const live = list.filter((a) => a.state === "running" || a.state === "idle");
  const ended = list.filter((a) => a.state !== "running" && a.state !== "idle" && (a.age ?? Infinity) <= recentSecs)
    .sort((x, y) => (x.age ?? 0) - (y.age ?? 0));
  return { live, ended };
}

/** A run's state for display: one the user asked to stop is recorded as a failure with reason=stopped, but is not one.
 *  Also embedded in the page via `${runState}` — keep it self-contained. */
export function runState(run: { state: string; reason?: string }): string {
  return run.state === "fail" && run.reason === "stopped" ? "stopped" : run.state;
}

/** Last path segment of a workspace path, for group headings. Also embedded in the page via `${shortWorkspace}`. */
export function shortWorkspace(ws: string | undefined): string {
  return (ws ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Workspace";
}

/** Compact duration ("45s", "3m07s", "2h05m", "1d03h"). Also embedded in the page via `${dur}`. */
export function dur(s: number): string {
  const p = (n: number) => String(Math.floor(n)).padStart(2, "0");
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${p(s % 60)}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${p((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d${p((s % 86400) / 3600)}h`;
}

/** Formats one quota meter's label+reading ("5h 82%", "week —"): the label always comes first so an unknown
 *  reading never reads as a stray "-" before the label. Also embedded in the page via `${quotaMetric}`. */
export function quotaMetric(label: string, value: string): string {
  const pct = /^(\d+)%?$/.exec(value)?.[1];
  return `${label} ${pct === undefined ? "—" : `${pct}%`}`;
}

/** A running agent's duration ticks locally between polls so cards don't look frozen; everything else (and the
 *  whole page once the connection drops) keeps the last reading verbatim. Also embedded via `${liveSecs}`. */
export function liveSecs(secs: number, state: string, atMs: number, nowMs: number, online: boolean): number {
  if (!online || state !== "running" || !Number.isFinite(atMs)) return secs;
  return secs + Math.max(0, Math.floor((nowMs - atMs) / 1000));
}

/** Which scoreboard columns apply to a role: fix/review rows are iterations of the same front (Rounds), impl rows
 *  are what a review approves or not (Approved) — showing both on every row would misstate rows where it's moot.
 *  Also embedded in the page via `${scoreCols}`. */
export function scoreCols(role: string): { rounds: boolean; approved: boolean } {
  return { rounds: role === "fix" || role === "review", approved: role === "impl" };
}

/** Percentage read from a quota reading string ("82%"), or undefined when there is no reading. Also embedded in
 *  the page via `${pctOf}` — keep it self-contained. */
export function pctOf(value: string): number | undefined {
  const n = /^(\d+)%?$/.exec(value)?.[1];
  return n === undefined ? undefined : Number(n);
}

export interface HeadlinePart { text: string; level: "ok" | "warn" | "err"; target?: string }
export interface HeadlineInput {
  runningAgents: number; idleAgents: number;
  issuesLoaded: boolean; actionIssues: number; pendingDecisions: number;
  ciRed: number;
  inboxLoaded: boolean; inboxFailures: number;
  quota: Quota[];
}

/** Builds the dashboard's one-sentence headline: what is running, then what needs action, then the tightest quota.
 *  Zero-count parts are left out (running agents and idle agents excepted the first time); issues/inbox parts are
 *  left out entirely until that data has loaded at least once. Also embedded in the page via `${headline}` — keep
 *  it self-contained. */
export function headline(x: HeadlineInput): HeadlinePart[] {
  const parts: HeadlinePart[] = [];
  parts.push(x.runningAgents > 0
    ? { text: `${x.runningAgents} agent${x.runningAgents === 1 ? "" : "s"} running`, level: "ok", target: "#agents" }
    : { text: "No agents running", level: "ok", target: "#agents" });
  if (x.idleAgents > 0) parts.push({ text: `${x.idleAgents} idle`, level: "ok", target: "#agents" });
  const action: HeadlinePart[] = [];
  if (x.issuesLoaded && x.actionIssues > 0)
    action.push({ text: `${x.actionIssues} issue${x.actionIssues === 1 ? "" : "s"} need${x.actionIssues === 1 ? "s" : ""} action`, level: "warn", target: "#issues" });
  if (x.issuesLoaded && x.pendingDecisions > 0)
    action.push({ text: `${x.pendingDecisions} pending decision${x.pendingDecisions === 1 ? "" : "s"}`, level: "warn", target: "#issues" });
  if (x.ciRed > 0) action.push({ text: `CI red on ${x.ciRed}`, level: "err", target: "#ci" });
  if (x.inboxLoaded && x.inboxFailures > 0)
    action.push({ text: `${x.inboxFailures} failure${x.inboxFailures === 1 ? "" : "s"} in the inbox`, level: "err", target: "#inbox" });
  if (action.length) parts.push(...action);
  else if (x.issuesLoaded && x.inboxLoaded) parts.push({ text: "nothing needs action", level: "ok" });
  let tightest: { pct: number; name: string; window: "5h" | "week"; reset?: number } | undefined;
  for (const q of x.quota) {
    if (q.off) continue;
    for (const w of [{ window: "5h" as const, value: q.five, reset: q.reset5h }, { window: "week" as const, value: q.week, reset: q.resetWeek }]) {
      const pct = pctOf(w.value);
      if (pct === undefined) continue;
      if (!tightest || pct > tightest.pct) tightest = { pct, name: q.name, window: w.window, reset: w.reset };
    }
  }
  if (tightest) {
    const lv = quotaLevel(String(tightest.pct));
    const level = lv === "over" ? "err" : lv === "warn" ? "warn" : "ok";
    const resetOptions = tightest.window === "week"
      ? { weekday: "short" as const, hour: "2-digit" as const, minute: "2-digit" as const }
      : { hour: "2-digit" as const, minute: "2-digit" as const };
    const resetText = tightest.reset ? `, resets ${new Date(tightest.reset * 1000).toLocaleTimeString([], resetOptions)}` : "";
    parts.push({ text: `tightest quota: ${tightest.name} ${tightest.window} ${tightest.pct}%${resetText}`, level, target: "#horde" });
  }
  return parts;
}

export type TriageReason = "ci-failed" | "verify-failed" | "changes-requested" | "pending-decisions" | "unreviewed";
type TriageFront = { ciState?: string; verify?: { result: string }; review?: { verdict: string }; unreviewed: boolean };
type TriageIssue = { ended?: boolean; age?: number; fronts?: TriageFront[]; plan?: { pendingDecisions?: unknown[] } };

/** Reasons a single front needs attention. While `busy` (an agent is already on it), only red CI still counts —
 *  failed verify, changes requested and unreviewed are not reasons, since an agent is already handling them. Also
 *  embedded in the page via `${frontReasons}` — keep it self-contained. */
export function frontReasons(front: TriageFront, busy: boolean): TriageReason[] {
  const reasons: TriageReason[] = [];
  if (front.ciState === "failed") reasons.push("ci-failed");
  if (!busy) {
    const changesRequested = front.review?.verdict === "changes" && front.unreviewed;
    if (front.verify?.result === "fail") reasons.push("verify-failed");
    if (changesRequested) reasons.push("changes-requested");
    else if (front.unreviewed) reasons.push("unreviewed");
  }
  return reasons;
}

export interface Triage { group: "action" | "active" | "ended" | "stale" | "hidden"; reasons: TriageReason[] }

/** Groups one issue for the dashboard's Issues section. `busy` is a running agent of the same workspace and issue
 *  in the latest board snapshot; `keepMs` is the dashboard's ended-run retention. Pending decisions and red CI are
 *  reasons regardless of `busy`. Also embedded in the page via `${issueTriage}` — keep it self-contained. */
export function issueTriage(issue: TriageIssue, busy: boolean, keepMs: number): Triage {
  const order: TriageReason[] = ["ci-failed", "verify-failed", "changes-requested", "pending-decisions", "unreviewed"];
  const present = new Set((issue.fronts ?? []).flatMap((f) => frontReasons(f, busy)));
  if ((issue.plan?.pendingDecisions?.length ?? 0) > 0) present.add("pending-decisions");
  const reasons = order.filter((r) => present.has(r));
  const ended = Boolean(issue.ended), age = issue.age ?? 0, stale = ended && age > keepMs;
  const group = reasons.length > 0 ? (stale ? "stale" : "action") : !ended ? "active" : age <= keepMs ? "ended" : "hidden";
  return { group, reasons };
}

/** Orders `action` issues by the most urgent reason present, then by most recent activity. Also embedded in the
 *  page via `${compareAction}` — keep it self-contained. */
export function compareAction(a: { reasons: TriageReason[]; age?: number }, b: { reasons: TriageReason[]; age?: number }): number {
  const order: TriageReason[] = ["ci-failed", "verify-failed", "changes-requested", "pending-decisions", "unreviewed"];
  const rank = (r: TriageReason[]) => Math.min(...r.map((x) => order.indexOf(x)), order.length);
  return rank(a.reasons) - rank(b.reasons) || (a.age ?? 0) - (b.age ?? 0);
}

export interface ScoreSummary { runs: number; okPct: number | null; approvedPct: number | null }

/** Scoreboard summary numbers: OK % weighted by runs, Approved % weighted by judged implementation runs. Also
 *  embedded in the page via `${scoreboardSummary}` — keep it self-contained. */
export function scoreboardSummary(rows: { role: string; n: number; ok: number; approved: number | null; n_appr: number }[]): ScoreSummary {
  const runs = rows.reduce((sum, r) => sum + r.n, 0);
  const okPct = runs ? Math.round(rows.reduce((sum, r) => sum + r.ok * r.n, 0) / runs) : null;
  const implRows = rows.filter((r) => r.role === "impl" && r.approved !== null);
  const weight = implRows.reduce((sum, r) => sum + r.n_appr, 0);
  const approvedPct = weight ? Math.round(implRows.reduce((sum, r) => sum + (r.approved ?? 0) * r.n_appr, 0) / weight) : null;
  return { runs, okPct, approvedPct };
}

export interface HordeEntry { agent: string; account?: string; off: boolean }
export interface HordeBlock { name: string; until: number; reason?: string }
export interface HordeRow {
  key: string;
  name: string;
  kind: "merged" | "agent" | "account" | "orphan";
  entries: HordeEntry[];
  names: string[];
  blocks: HordeBlock[];
  blockName: string;
  sharedWith: string[];
  state: "on" | "off" | "blocked";
  parent?: "off" | "blocked";
  line?: Quota;
  subs: Quota[];
}
export interface HordeStep { action: string; args: Record<string, unknown> }
export interface HordeSnapshot { roster?: RosterEntry[]; quota?: { lines: Quota[] }; blocks?: Record<string, { until: number; reason?: string }> }

export interface CampOrc { name: string; state: "working" | "off" | "ready"; count: number; text: string; until?: number; title?: string; slot: number }
type CampSnapshot = Pick<Snapshot, "agents" | "roster" | "quota" | "blocks">;

/** Short restore label in the viewer's timezone: time today, weekday and time within six days, else the date. */
export function campRestoreText(until: number, now = Date.now()): { text: string; title: string } {
  const target = new Date(until * 1000), current = new Date(now);
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((day(target) - day(current)) / 86_400_000);
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", options).format(target);
  const time = format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const title = format({ year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (days === 0) return { text: time, title };
  if (days > 0 && days <= 6) return { text: `${format({ weekday: "short" })} ${time}`, title };
  return { text: format({ month: "short", day: "numeric" }), title };
}

/** Assigns stable, distinct palette slots to names using the mock's FNV-1a hue mapping. */
export function campColorSlots(names: string[]): Map<string, number> {
  const hash = (name: string) => {
    let value = 2166136261;
    for (const char of name) value = Math.imul(value ^ char.charCodeAt(0), 16777619) >>> 0;
    value ^= value >>> 15;
    return value >>> 0;
  };
  const slots = new Map<string, number>(), used = new Set<number>();
  for (const name of [...new Set(names)].sort()) {
    const start = hash(name) % 12;
    let slot = start;
    if (used.size < 12) while (used.has(slot)) slot = (slot + 1) % 12;
    slots.set(name, slot);
    used.add(slot);
  }
  return slots;
}

/** Builds one camp orc per configured agent, then adds live unconfigured agents. */
export function campOrcs(snapshot: CampSnapshot): CampOrc[] {
  const roster = snapshot.roster ?? [], agents = snapshot.agents ?? [], lines = snapshot.quota?.lines ?? [], blocks = snapshot.blocks ?? {};
  const names = [...new Set(roster.map((entry) => entry.agent))];
  for (const run of agents) if ((run.state === "running" || run.state === "idle") && !names.includes(run.agent)) names.push(run.agent);
  const slots = campColorSlots(names), result: CampOrc[] = [];
  for (const name of names) {
    const entries = roster.filter((entry) => entry.agent === name), runs = agents.filter((run) => run.agent === name && (run.state === "running" || run.state === "idle"));
    const working = runs.filter((run) => run.state === "running").length;
    if (working) {
      result.push({ name, state: "working", count: working, text: working > 1 ? `working ×${working}` : "working", slot: slots.get(name)! });
      continue;
    }
    const root = entries.find((entry) => !entry.account), accounts = entries.filter((entry) => Boolean(entry.account));
    const rootOff = root?.state === "disabled" || root?.state === "blocked";
    const accountsOff = accounts.length > 0 && accounts.every((entry) => entry.state === "disabled" || entry.state === "blocked");
    if (rootOff || accountsOff) {
      let until: number | undefined;
      if (root?.state === "blocked") {
        until = root.until;
        if (accounts.length && accounts.every((entry) => entry.state === "blocked")) until = Math.max(root.until ?? -Infinity, ...accounts.map((entry) => entry.until ?? -Infinity));
      } else if (!rootOff && accounts.length && accounts.every((entry) => entry.state === "blocked")) until = Math.min(...accounts.map((entry) => entry.until ?? Infinity));
      const restore = Number.isFinite(until) ? campRestoreText(until!) : undefined;
      result.push({ name, state: "off", count: 0, text: restore ? `off until ${restore.text}` : "off", ...(Number.isFinite(until) ? { until, title: restore?.title } : {}), slot: slots.get(name)! });
      continue;
    }
    const enabledAccounts = entries.filter((entry) => Boolean(entry.account) && entry.state === "enabled");
    const available = enabledAccounts.length ? enabledAccounts.map((entry) => entry.name) : [root?.name ?? name];
    const exhausted = available.length > 0 && available.every((account) => {
      const quota = lines.filter((line) => line.name === account && !line.off);
      return quota.some((line) => [line.five, line.week].some((value) => (pctOf(value) ?? -1) >= 100));
    });
    if (exhausted) {
      result.push({ name, state: "off", count: 0, text: "out of quota", slot: slots.get(name)! });
      continue;
    }
    result.push({ name, state: "ready", count: runs.length, text: runs.length > 1 ? `idle ×${runs.length}` : runs.length ? "idle" : "ready", slot: slots.get(name)! });
  }
  return result;
}

/** Builds one control row per pick target and keeps every matching or orphaned quota line visible. */
export function hordeRows(snapshot: HordeSnapshot): HordeRow[] {
  const roster = snapshot.roster ?? [], lines = snapshot.quota?.lines ?? [], blocks = snapshot.blocks ?? {};
  const grouped = new Map<string, RosterEntry[]>();
  for (const entry of roster) grouped.set(entry.agent, [...(grouped.get(entry.agent) ?? []), entry]);
  const rows: HordeRow[] = [], claimed = new Set<Quota>();
  const make = (key: string, name: string, kind: HordeRow["kind"], entries: HordeEntry[], names: string[], blockName: string,
    parent?: HordeRow["parent"]): HordeRow => {
    const own = lines.filter((line) => names.includes(line.name.split("/")[0]));
    own.forEach((line) => claimed.add(line));
    const line = own.find((item) => item.name === blockName);
    const rowBlocks = [...new Set(names)].filter((n) => blocks[n]).map((n) => ({ name: n, ...blocks[n] }));
    const state = entries.some((entry) => entry.off) ? "off" : rowBlocks.length ? "blocked" : "on";
    const peers = new Set(roster.filter((entry) => entry.name === blockName && !entries.some((ownEntry) => ownEntry.agent === entry.agent)).map((entry) => entry.agent));
    return { key, name, kind, entries, names: [...new Set(names)], blocks: rowBlocks, blockName, sharedWith: [...peers], state, ...(parent ? { parent } : {}), line, subs: own.filter((item) => item !== line) };
  };
  for (const [agent, entries] of grouped) {
    const root = entries.find((entry) => !entry.account), accounts = entries.filter((entry) => !!entry.account);
    if (accounts.length <= 1) {
      const account = accounts[0], controls = [root, account].filter((entry): entry is RosterEntry => !!entry);
      const names = controls.map((entry) => entry.name);
      rows.push(make("m:" + agent, account && account.name !== agent ? agent + " / " + account.name : agent, "merged",
        controls.map((entry) => ({ agent: entry.agent, ...(entry.account ? { account: entry.account } : {}), off: entry.state === "disabled" })),
        names, account?.name ?? agent));
      continue;
    }
    const parentState = root?.state === "disabled" ? "off" : root?.state === "blocked" ? "blocked" : undefined;
    rows.push(make("a:" + agent, agent, "agent", [{ agent, off: root?.state === "disabled" }], [agent], agent));
    for (const account of accounts) rows.push(make("c:" + agent + ":" + account.name, account.name, "account",
      [{ agent, account: account.account, off: account.state === "disabled" }], [account.name], account.name, parentState));
  }
  for (const line of lines) if (!claimed.has(line)) rows.push({ key: "o:" + line.name, name: line.name, kind: "orphan", entries: [], names: [], blocks: [], blockName: "", sharedWith: [], state: "on", line, subs: [] });
  return rows;
}

/** Plans a row transition using only its own entry flags and blocks. */
export function hordeSteps(row: HordeRow, to: "on" | "off" | "quota" | "day"): HordeStep[] {
  const steps: HordeStep[] = [];
  const run = (action: string, args: Record<string, unknown>) => steps.push({ action, args });
  if (to === "on") {
    for (const entry of row.entries) if (entry.off) run("agent.on", { agent: entry.agent, ...(entry.account ? { account: entry.account } : {}) });
    for (const block of row.blocks) run("unblock", { name: block.name });
  } else if (to === "off") {
    const targets = row.kind === "account" ? row.entries : row.entries.filter((entry) => !entry.account);
    for (const entry of targets) run("agent.off", { agent: entry.agent, ...(entry.account ? { account: entry.account } : {}) });
    for (const block of row.blocks) run("unblock", { name: block.name });
  } else {
    run("block", { name: row.blockName, ...(to === "day" ? { days: 1 } : { quota: true }) });
    for (const block of row.blocks) if (block.name !== row.blockName) run("unblock", { name: block.name });
    for (const entry of row.entries) if (entry.off) run("agent.on", { agent: entry.agent, ...(entry.account ? { account: entry.account } : {}) });
  }
  return steps;
}

/** Restores just the changed flags and blocks; old expired blocks are deliberately omitted. */
export function hordeUndo(before: HordeRow, now: HordeRow, nowSecs: number): HordeStep[] {
  const steps: HordeStep[] = [], key = (entry: HordeEntry) => entry.agent + "\0" + (entry.account ?? "");
  const oldEntries = new Map(before.entries.map((entry) => [key(entry), entry])), currentEntries = new Map(now.entries.map((entry) => [key(entry), entry]));
  const oldBlocks = new Map(before.blocks.map((block) => [block.name, block])), currentBlocks = new Map(now.blocks.map((block) => [block.name, block]));
  for (const [name, old] of oldBlocks) {
    if (old.until <= nowSecs) continue;
    const current = currentBlocks.get(name);
    if (!current || current.until !== old.until || current.reason !== old.reason)
      steps.push({ action: "block", args: { name, until: old.until, ...(old.reason === undefined ? {} : { reason: old.reason }) } });
  }
  for (const [name] of currentBlocks) if (!oldBlocks.has(name) || oldBlocks.get(name)!.until <= nowSecs)
    steps.push({ action: "unblock", args: { name } });
  for (const [id, old] of oldEntries) {
    const current = currentEntries.get(id);
    if (current && old.off !== current.off) steps.push({ action: old.off ? "agent.off" : "agent.on", args: { agent: old.agent, ...(old.account ? { account: old.account } : {}) } });
  }
  return steps;
}

/** Compares the exact off flags and block contents represented by two horde rows. */
export function hordeSame(a: HordeRow, b: HordeRow): boolean {
  const flags = (row: HordeRow) => row.entries.map((entry) => [entry.agent, entry.account ?? "", entry.off]).sort((x, y) => String(x[0]) .localeCompare(String(y[0])) || String(x[1]).localeCompare(String(y[1])));
  const blockState = (row: HordeRow) => row.blocks.map((block) => [block.name, block.until, block.reason ?? ""]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
  return JSON.stringify(flags(a)) === JSON.stringify(flags(b)) && JSON.stringify(blockState(a)) === JSON.stringify(blockState(b));
}

/** Validates and formats the dashboard's minute precision restore timestamp. */
export function dashUntilArg(value: unknown, nowMs = Date.now()): { value?: string; error?: string } {
  if (typeof value !== "number" || !Number.isFinite(value)) return { error: "Invalid --until timestamp; expected finite epoch seconds" };
  const rounded = Math.ceil(value / 60) * 60, nowSecs = nowMs / 1000;
  if (!Number.isFinite(rounded) || rounded <= nowSecs || rounded > nowSecs + 365 * 86400)
    return { error: "Invalid --until timestamp; it must be in the future and no more than one year ahead" };
  const date = new Date(rounded * 1000), pad = (n: number) => String(n).padStart(2, "0");
  return { value: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}` };
}

const CSS = `
:root{color-scheme:dark light;
  --bg:#18161e;--panel:#221f29;--panel2:#2a2634;--ink:#f0ece0;--ink2:#cac5b8;--mut:#aaa4b7;--line:#3e3c4c;--line2:#817c91;
  --accent:#6aa531;--accent-dim:#3f6e26;--accent-bright:#9bd14a;--ok:#3fc9a3;--warn:#e2b246;--err:#ff6b5d;--wood:#b57b4f;
  --shadow:rgba(0,0,0,.6);--step:4px;--header-height:0px;--sky:#1d1a28;--far:#262237;--near:#1f2b22;--ground:#2b3a24;--camp-working:#9bd14a;--edge:#3f6e26;--star:#68647c;--sprite-muted:#b9b4c6;--sprite-outline:#18161e;--sprite-white:#f0ece0;--sprite-light:#9bd14a;--sprite-mid:#6aa531;--sprite-dark:#3f6e26;--sprite-jacket:#3e3c4c;--sprite-lapel:#68647c;--sprite-red:#d63428;--sprite-brown:#965c30;--sprite-brown-dark:#6b4020;--sprite-gold:#e2b246;--sprite-orange:#e8792b}
@media(prefers-color-scheme:light){:root{
  --bg:#f0ece0;--panel:#fbfaf4;--panel2:#f3efe2;--ink:#18161e;--ink2:#3e3c4c;--mut:#625c70;--line:#dcd5c2;--line2:#81798a;
  --accent:#3f6e26;--accent-dim:#2f5420;--accent-bright:#3f6e26;--ok:#14765f;--warn:#8a6315;--err:#b62a20;--wood:#7a4a26;
  --shadow:rgba(24,22,30,.16);--sky:#e4ead9;--far:#cfdcbf;--near:#a9c48c;--ground:#d3dfb4;--camp-working:#2f5420;--edge:#6aa531;--star:#e4ead9;--sprite-muted:#b9b4c6;--sprite-outline:#18161e;--sprite-white:#f0ece0;--sprite-light:#9bd14a;--sprite-mid:#6aa531;--sprite-dark:#3f6e26;--sprite-jacket:#3e3c4c;--sprite-lapel:#68647c;--sprite-red:#d63428;--sprite-brown:#965c30;--sprite-brown-dark:#6b4020;--sprite-gold:#e2b246;--sprite-orange:#e8792b}}
*{box-sizing:border-box}
html{max-width:100%;scroll-padding-top:calc(var(--header-height) + 12px)}
body{max-width:100%;overflow-x:clip;margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums}
@font-face{font-family:DashPixel;src:url('${DASH_FONT}') format('woff2');font-style:normal;font-weight:600;font-display:swap}
h1,h2,dialog h3{font-family:DashPixel,ui-monospace,monospace;font-weight:600;letter-spacing:0;text-transform:none;text-shadow:none}
.trunc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
/* Stepped pixel frame: an outer box (clipped, colored as the border) holds an inner .frame (clipped the same way,
   inset by the outer's padding) so the "border" is an actual filled ring that follows every step, corner included —
   a plain CSS border drawn on a clipped box only covers the straight edges and leaves the notches unbordered. */
.pixel-box{background:var(--line);padding:2px;min-width:0}
.pixel-box,.pixel-box>.frame{clip-path:polygon(0 var(--step),var(--step) var(--step),var(--step) 0,calc(100% - var(--step)) 0,calc(100% - var(--step)) var(--step),100% var(--step),
  100% calc(100% - var(--step)),calc(100% - var(--step)) calc(100% - var(--step)),calc(100% - var(--step)) 100%,
  var(--step) 100%,var(--step) calc(100% - var(--step)),0 calc(100% - var(--step)))}
.pixel-box>.frame{background:var(--panel);padding:16px;height:100%;min-width:0}
header{position:sticky;top:0;background:var(--panel);border-bottom:2px solid var(--line);padding:8px max(20px,calc((100vw - 1320px)/2));z-index:3;
  display:flex;align-items:center;gap:20px;flex-wrap:wrap;max-width:100%;min-height:52px}
.brand{display:flex;align-items:center;gap:10px;min-width:0;flex:none}
#mascot svg{width:100%;height:100%;display:none}
#mascot[data-pose=running] .pose-running,#mascot[data-pose=idle] .pose-idle,#mascot[data-pose=alert] .pose-alert,#mascot[data-pose=offline] .pose-offline{display:block}
h1{margin:0;font-size:26px;line-height:1}
h2{font-size:20px;margin:0 0 12px;color:var(--ink2)}
.status{font-size:12px;color:var(--mut);margin-left:auto;text-align:right}
#offline{display:none;color:var(--err);font-weight:700}
.headline{flex:1 1 280px;margin:0;font-size:13px;color:var(--ink2)}
.headline .sep{color:var(--mut);margin:0 5px}
.headline a{color:inherit;text-decoration:underline dotted}
.lv-warn{color:var(--warn)}
.camp{height:118px;position:relative;overflow:hidden;background:var(--sky)}
.camp-sprites{position:absolute;width:0;height:0;overflow:hidden}
.camp-scene{position:absolute;inset:0;width:100%;height:118px;display:block}
@media(prefers-color-scheme:light){.camp-scene rect[fill="var(--star)"]{display:none}}
.camp-layout{position:relative;height:118px;padding:0 20px 6px;display:flex;align-items:flex-end;gap:28px}
.camp-chief-fire{display:flex;align-items:flex-end;gap:14px;padding-bottom:8px;flex:none}
.chief-art{width:80px;height:96px;flex:none}
.camp-fire{width:50px;height:40px;position:relative;flex:none}
.camp-fire svg{position:absolute;bottom:0;width:100%;height:100%}
.camp-fire .fire-b{opacity:0}
.camp-list{list-style:none;padding:0 0 6px;margin:0;flex:1;display:flex;align-items:flex-end;justify-content:space-evenly;gap:12px;min-width:0}
.camp-orc{display:flex;flex-direction:column;align-items:center;gap:3px;min-width:0}
.camp-orc-sprite{--orc:hsl(var(--orc-hue) 62% 58%);--orc-dark:hsl(var(--orc-hue) 58% 42%)}
.camp-orc-sprite[data-orc-tone=muted]{--orc:hsl(var(--orc-hue) 26% 48%);--orc-dark:hsl(var(--orc-hue) 26% 35%)}
.orc-art{display:block;flex:none;shape-rendering:crispEdges}
.camp-orc[data-state=working] .orc-up{animation:hammer-up .9s steps(1,end) infinite}
.camp-orc[data-state=working] .orc-down{position:absolute;inset:0;opacity:0;animation:hammer-down .9s steps(1,end) infinite}
.orc-frame{position:relative;display:block;flex:none}
.camp-name{max-width:132px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600;line-height:1.2}
.camp-state{font-size:12px;color:var(--ink2);white-space:nowrap;line-height:1.2}
.camp-orc[data-state=working] .camp-state{color:var(--camp-working)}
.camp.offline{opacity:.5}
.camp.offline .camp-fire svg{display:none}
.camp.offline .camp-fire:after{content:"";position:absolute;bottom:0;left:10px;width:30px;height:8px;background:repeating-linear-gradient(90deg,var(--wood) 0 8px,var(--accent-dim) 8px 12px)}
.camp.offline .orc-up,.camp.offline .orc-down{animation:none!important}
@keyframes hammer-up{0%,49%{opacity:1}50%,100%{opacity:0}}@keyframes hammer-down{0%,49%{opacity:0}50%,100%{opacity:1}}@keyframes camp-fire-a{0%,49%{opacity:1}50%,100%{opacity:0}}@keyframes camp-fire-b{0%,49%{opacity:0}50%,100%{opacity:1}}.fire-a{animation:camp-fire-a .6s steps(1,end) infinite}.fire-b{animation:camp-fire-b .6s steps(1,end) infinite}
.camp.compact{height:auto;min-height:118px;overflow:visible;background:var(--ground)}
.camp.compact .camp-scene,.camp.compact .camp-chief-fire{display:none}
.camp.compact .camp-layout{height:auto;min-height:118px;padding:12px;border-top:3px solid var(--edge)}
.camp.compact .camp-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:12px 4px;align-content:center;align-items:center;padding:0}
.camp.compact .camp-name{max-width:104px}
.camp.compact .orc-art{width:48px;height:36px}
main{max-width:1320px;margin:auto;padding:20px;display:flex;flex-direction:column;gap:16px}
.columns{display:grid;gap:16px;grid-template-columns:minmax(0,1fr) minmax(260px,340px);align-items:start;min-width:0}
.col-main,.col-side{display:flex;flex-direction:column;gap:16px;min-width:0}
.muted{color:var(--mut)}
.text-err{color:var(--err)}
#agents .cards{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px}
.group{margin:0}
.ended{margin-top:12px;font-size:12px}.ended summary{cursor:pointer}
.group-head{font-size:12px;color:var(--ink2);margin-bottom:8px;display:flex;gap:8px;align-items:baseline}
.group-head .n{color:var(--mut)}
.agent-grid{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));width:max-content;max-width:100%}
.agent{background:var(--panel2);border:1px solid var(--line);padding:8px 10px;position:relative;min-width:0}
.agent .top{display:flex;align-items:center;gap:6px;font-weight:600;min-width:0}
.agent .top b{flex:none;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agent .top .model{flex:1}
.dot{width:9px;height:9px;flex:none;border-radius:1px;background:var(--mut)}
.st-run .dot{background:var(--accent-bright);box-shadow:0 0 0 2px color-mix(in srgb,var(--accent-bright) 25%,transparent)}
.st-idle .dot{background:var(--warn)}
.st-fail .dot{background:var(--err)}
.st-done .dot{background:var(--ok)}
.agent .sub{font-size:12px;color:var(--mut);margin-top:3px}
.agent .foot{display:flex;flex-wrap:wrap;gap:4px 8px;justify-content:space-between;align-items:center;margin-top:6px;font-size:12px}
.agent .foot .agent-actions{display:flex;gap:5px}
.pill{display:inline-block;padding:1px 7px;font-size:11px;border:1px solid currentColor}
.pill.unreviewed{color:var(--warn);background:color-mix(in srgb,var(--warn) 16%,transparent)}
.row{padding:8px 0;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
.compact .cards{display:flex;align-items:center;gap:8px;font-size:13px}
.compact h2{display:inline;margin:0;font-size:16px}
.compact>.frame{display:flex;align-items:center;gap:10px;padding:10px 16px}
.horde-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:8px}.horde-table{table-layout:fixed}.horde-table th{position:static}.horde-table td:first-child{font-weight:600;overflow-wrap:anywhere}.horde-table select{width:100%;min-width:0;max-width:100%;font:inherit;font-size:12px;background:var(--panel2);color:var(--ink);border:1px solid var(--line2);padding:4px}.horde-meter{min-width:0}.horde-meta{font-size:11px;color:var(--mut);overflow-wrap:anywhere}.horde-sub td:first-child{padding-left:24px;font-weight:400}.horde-account td:first-child{padding-left:16px}.horde-commands{display:flex;gap:4px;flex-wrap:wrap}.horde-cmd{font-size:11px;color:var(--ink2);background:var(--panel2);border:1px solid var(--line);cursor:copy;overflow-wrap:anywhere}.horde-shared{font-size:11px;color:var(--warn)}
.qbar{height:9px;background:var(--panel2);border:1px solid var(--line);position:relative}
.qfill{height:100%;background-image:repeating-linear-gradient(90deg,var(--c) 0 6px,transparent 6px 8px)}
.qfill.lv-ok{--c:var(--ok)}.qfill.lv-warn{--c:var(--warn)}.qfill.lv-over{--c:var(--err)}.qfill.lv-unknown{--c:var(--line2)}
table{width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed}
th,td{text-align:left;border-top:1px solid var(--line);padding:7px 6px;vertical-align:middle}
th{color:var(--mut);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
#scoreboard th:nth-child(1),#scoreboard td:nth-child(1){width:9%}#scoreboard th:nth-child(2),#scoreboard td:nth-child(2){width:14%}#scoreboard th:nth-child(3),#scoreboard td:nth-child(3){width:19%}
#scoreboard th:nth-child(4),#scoreboard td:nth-child(4){width:8%}#scoreboard th:nth-child(5),#scoreboard td:nth-child(5){width:9%}#scoreboard th:nth-child(6),#scoreboard td:nth-child(6){width:8%}
#scoreboard th:nth-child(7),#scoreboard td:nth-child(7){width:19%}#scoreboard th:nth-child(8),#scoreboard td:nth-child(8){width:14%}
.apprcell{display:flex;align-items:center;gap:6px;min-width:0}
.apprbar{width:64px;height:8px;background:var(--panel2);border:1px solid var(--line);flex:none}
.apprfill{height:100%;background-image:repeating-linear-gradient(90deg,var(--accent) 0 5px,transparent 5px 7px)}
.scroll{overflow:auto}
.issue-card{padding:10px 0;border-top:1px solid var(--line)}.issue-card:first-child{border-top:0}.issue-head{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}.issue-meta,.front-meta{font-size:12px;color:var(--mut)}
.front-row{margin:8px 0 0 12px;padding:8px;background:var(--panel2);border-left:3px solid var(--line2);min-width:0}.front-title{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.front-details{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:5px;font-size:12px}.level-ok{color:var(--ok)}.level-warn{color:var(--warn)}.level-stop{color:var(--err)}.issue-answer{margin-top:8px}.issue-answer summary{cursor:pointer;color:var(--accent-bright)}.issue-answer pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto;background:var(--panel);padding:8px;font:12px/1.5 ui-monospace,monospace}
.issues-more{margin-top:10px}
.issue-groups details{margin-top:12px;font-size:12px}.issue-groups summary{cursor:pointer}
.score-line{font-size:13px;margin-bottom:10px}
#scoreboard-dialog .scroll{max-height:70vh}
.flash{animation:pulse .9s ease-out}
.action{font:inherit;font-size:12px;padding:3px 7px;background:var(--panel2);color:var(--ink);border:1px solid var(--line2);cursor:pointer}.action:disabled,.action[aria-disabled=true]{opacity:.45;cursor:not-allowed}
#tail-panel{position:fixed;z-index:6;left:16px;right:16px;bottom:16px;max-width:900px;margin:auto;background:var(--panel);color:var(--ink);border:2px solid var(--line2);box-shadow:0 8px 32px var(--shadow);padding:12px}
#tail-panel[hidden]{display:none}#tail-head{display:flex;justify-content:space-between;align-items:center;gap:8px}#tail-notice{color:var(--mut);font-size:12px;margin:5px 0}#tail-output{white-space:pre-wrap;overflow-wrap:anywhere;max-height:min(55vh,520px);overflow:auto;margin:0;background:var(--panel2);padding:9px;font:12px/1.5 ui-monospace,monospace}
#toast{position:fixed;right:16px;bottom:16px;z-index:7;overflow-wrap:anywhere;max-width:min(520px,90vw);background:var(--panel);border:2px solid var(--line2);padding:10px 14px;white-space:pre-wrap;display:none;box-shadow:0 4px 18px var(--shadow)}
dialog{max-width:min(620px,94vw);width:94vw;background:var(--panel);color:var(--ink);border:2px solid var(--line2);padding:18px;box-shadow:0 8px 32px var(--shadow)}dialog::backdrop{background:rgba(0,0,0,.65)}dialog label{display:block;margin:10px 0 5px;font-size:13px;color:var(--ink2)}dialog textarea,dialog select{width:100%;font:inherit;background:var(--panel2);color:var(--ink);border:1px solid var(--line2);padding:8px}dialog textarea{resize:vertical;min-height:150px}dialog .dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
@keyframes pulse{0%{box-shadow:0 0 0 2px var(--accent-bright)}100%{box-shadow:0 0 0 0 transparent}}
@media(prefers-reduced-motion:reduce){.flash{animation:none}}
@media(prefers-reduced-motion:reduce){.orc-up,.orc-down,.fire-a,.fire-b{animation:none!important}}
@media(max-width:1000px){.columns{grid-template-columns:1fr}}
@media(max-width:780px){main{padding:12px}header{padding:8px 12px;gap:8px}.pixel-box>.frame{padding:12px}#agents .cards{flex-direction:column}.agent-grid{width:100%}}
@media(max-width:620px){.horde-table,.horde-table tbody{display:block}.horde-table thead{position:absolute;clip:rect(0 0 0 0);clip-path:inset(50%);height:1px;width:1px;overflow:hidden}.horde-table tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);border-top:1px solid var(--line);padding:6px 0}.horde-table td{width:auto!important;border:0;padding:4px}.horde-table td:first-child{grid-column:1/-1}.horde-table td:nth-child(4){grid-column:1}.horde-table td:nth-child(5){grid-column:2;grid-row:3}.horde-meter{min-width:0}}
@media(max-width:620px){header{position:static}}
@media(max-width:420px){h1{font-size:26px}.headline{flex-basis:100%}.status{margin-left:auto}}
`;

export const DASH_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>orq dashboard</title><link rel="icon" href="${faviconDataUri()}">
<style>${CSS}</style></head><body data-actions="enabled">
<header>
<div class="brand"><h1>orq</h1></div>
<p class="headline" id="headline" aria-live="off">Waiting for data…</p>
<div class="status"><span id="offline">Offline · reconnecting</span><span id="updated">Waiting for data…</span></div>
</header>
<section class="camp" id="camp" aria-label="Agent camp">
${campSpriteSymbols()}
${campSceneSvg()}
<div class="camp-layout"><div class="camp-chief-fire"><div id="mascot" class="chief-art" data-pose="idle">${mascotSvgs()}</div><div class="camp-fire" aria-hidden="true"><svg class="fire-a" viewBox="0 0 10 8" shape-rendering="crispEdges"><use href="#orc-fire"/></svg><svg class="fire-b" viewBox="0 0 10 8" shape-rendering="crispEdges"><use href="#orc-fire2"/></svg></div></div>
<ul id="camp-orcs" class="camp-list" aria-label="Configured agents in camp"></ul></div></section>
<main>
<section id="agents" class="pixel-box" tabindex="-1"><div class="frame"><h2>Agents</h2><div class="cards"></div></div></section>
<section id="issues" class="pixel-box" tabindex="-1"><div class="frame"><h2>Issues</h2><div class="cards"></div><div class="issues-more"></div><div class="issue-groups"></div></div></section>
<div class="columns">
<div class="col-main">
<section id="inbox" class="pixel-box" tabindex="-1"><div class="frame"><h2>Inbox</h2><div class="cards"></div></div></section>
<section id="horde" class="pixel-box" tabindex="-1"><div class="frame"><div class="horde-head"><h2>The horde</h2><label><input id="horde-cli-toggle" type="checkbox"> Show CLI commands</label></div><table class="horde-table"><thead><tr><th>Name</th><th>5h</th><th>Week</th><th>State</th><th>Control</th></tr></thead><tbody></tbody></table></div></section>
</div>
<aside class="col-side">
<section id="queue" class="pixel-box" tabindex="-1"><div class="frame"><h2>Test queue</h2><div class="cards"></div></div></section>
<section id="ci" class="pixel-box" tabindex="-1"><div class="frame"><h2>CI</h2><div class="cards"></div></div></section>
<section id="ended-agents" class="pixel-box"><div class="frame"><h2>Ended agents</h2><div class="cards"></div></div></section>
<section id="score-summary" class="pixel-box"><div class="frame"><h2>Scoreboard</h2><p class="score-line"></p><button id="full-scoreboard" class="action" type="button">Full scoreboard</button></div></section>
<section id="tools" class="pixel-box"><div class="frame"><h2>Tools</h2><button id="gc" class="action" type="button">GC report</button></div></section>
</aside>
</div>
</main>
<dialog id="scoreboard-dialog" aria-label="Full scoreboard · 7 days"><div class="scroll"></div><div class="dialog-actions"><button id="scoreboard-close" class="action" type="button">Close</button></div></dialog>
<section id="tail-panel" role="region" tabindex="-1" aria-label="Agent tail" hidden><div id="tail-head"><strong id="tail-title">Agent tail</strong><button id="tail-close" class="action" type="button" aria-label="Close agent tail">Close</button></div><div id="tail-notice" role="status"></div><pre id="tail-output"></pre></section>
<div id="toast" role="status" aria-live="polite"></div>
<script>
${dur}
${quotaLevel}
${posture}
${campColorSlots}
${campRestoreText}
${campOrcs}
${splitAgents}
${runState}
${shortWorkspace}
${quotaMetric}
${liveSecs}
${scoreCols}
${pctOf}
${headline}
${frontReasons}
${issueTriage}
${compareAction}
${scoreboardSummary}
let endedOpen=false,online=true,lastSnapshot=null,toastTimer=null;
let lastIssues=null,issuesLoaded=false,inboxLoaded=false,inboxFailures=0,actionExpanded=false;
const issueCache=new Map(),groupOpen={active:false,ended:false,stale:false};
let tailUnit=null,tailTimer=null,tailBusy=false,tailGeneration=0;
const campNodes=new Map(),campColorByName=new Map();
const campMedia=typeof window!=='undefined'&&window.matchMedia?window.matchMedia('(max-width:1023px)'):null;
const headerMedia=typeof window!=='undefined'&&window.matchMedia?window.matchMedia('(max-width:620px)'):null;
let campNarrow=Boolean(campMedia&&campMedia.matches);
campMedia?.addEventListener?.('change',event=>{campNarrow=event.matches;if(lastSnapshot)renderCamp(lastSnapshot)});
let measuredHeaderHeight=0;
const setHeaderOffset=()=>document.documentElement.style.setProperty('--header-height',(headerMedia?.matches?0:measuredHeaderHeight)+'px');
headerMedia?.addEventListener?.('change',setHeaderOffset);
if(typeof ResizeObserver==='function')new ResizeObserver(entries=>{const header=entries[0]?.target;measuredHeaderHeight=header?.getBoundingClientRect().height||entries[0]?.contentRect.height||0;setHeaderOffset()}).observe(document.querySelector('header'));
let actionToken=document.body.dataset.actions==='enabled'?new URLSearchParams(location.search).get('token'):null;if(location.search){history.replaceState(null,'',location.pathname+location.hash)}
const el=(tag,cls,text,title)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);if(title)n.title=title;return n};
function toast(text){const n=document.getElementById('toast'),undoKey=document.activeElement?.dataset?.hordeUndoKey;clearTimeout(toastTimer);n.onmouseenter=n.onmouseleave=n.onfocusin=n.onfocusout=null;n.textContent=text;n.style.display='block';toastTimer=setTimeout(()=>n.style.display='none',4500);if(undoKey)hordeNodes.get(undoKey)?.select?.focus()}
async function action(name,args={},quiet=false){if(!actionToken){if(!quiet)toast('Actions need a token URL from this orq dash run');return null}try{const r=await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json','X-Orq-Token':actionToken},body:JSON.stringify({action:name,...args})});const data=await r.json();if(!quiet&&(!data.command||!r.ok))toast(data.output||data.error||'Done');if(!quiet&&r.ok&&(!data.command||args.confirm)){const b=await fetch('/api/board',{cache:'no-store'});if(b.ok)update(await b.json());const i=await fetch('/api/issues',{cache:'no-store'});if(i.ok)applyIssues(await i.json())}return data}catch{if(!quiet)toast('Action failed · dashboard offline');return {ok:false,output:'Action failed · dashboard offline'}}}
/** Asks the server for the exact command and the user to confirm it, below an optional note. */
async function confirmWork(name,args,note=''){
  const preview=await action(name,{...args,preview:true});
  if(!preview?.ok||!preview.command){toast(preview?.error||preview?.output||'Could not preview action');return false}
  const followup=preview.followupFile?'\\n\\nThis creates '+preview.followupFile+' in the issue folder.':'';
  return confirm((note?note+'\\n\\n':'')+'Run this command?\\n\\n'+preview.command+followup);
}
async function workAction(name,args,label){
  if(!await confirmWork(name,args))return;
  const result=await action(name,{...args,confirm:true});
  if(result?.ok)toast(result.output||label+' started'+(result.pid?' · pid '+result.pid:'')+'\\n'+result.command);
  else if(result?.error)toast(result.error)
}
function workButton(label,name,args,unavailable){
  const b=el('button','action',label);b.type='button';const reason=unavailable||'';b.disabled=!actionToken||Boolean(reason);
  b.title=reason||(!actionToken?'Open the token URL printed by this orq dash run to enable actions':label);
  b.addEventListener('click',async()=>{
    let extra={};
    if(name==='agent.resume'){const input=await resumeInput();if(!input)return;extra=input}
    await workAction(name,{...args,...extra},label)
  });return b
}
function resumeInput(){return new Promise(resolveInput=>{
  const d=el('dialog'),form=document.createElement('form'),label=el('label','','Follow-up prompt'),textarea=document.createElement('textarea'),reasonLabel=el('label','','Reason'),reason=document.createElement('select'),actions=el('div','dialog-actions'),cancel=el('button','action','Cancel'),preview=el('button','action','Preview command');
  textarea.required=true;textarea.placeholder='Describe the follow-up in plain text';label.append(textarea);
  for(const value of ['review','verify','unblock','external']){const option=document.createElement('option');option.value=value;option.textContent=value;reason.append(option)}reasonLabel.append(reason);
  cancel.type='button';cancel.addEventListener('click',()=>d.close('cancel'));preview.type='submit';actions.append(cancel,preview);form.append(label,reasonLabel,actions);d.append(form);document.body.append(d);
  d.addEventListener('close',()=>{const value=d.returnValue==='submit'?{prompt:textarea.value,reason:reason.value}:null;d.remove();resolveInput(value)},{once:true});
  form.addEventListener('submit',event=>{event.preventDefault();if(!textarea.value.trim())return;d.close('submit')});d.showModal();textarea.focus()
})}
function actionButton(label,name,args,confirmation){
  const b=el('button','action',label);
  b.type='button';b.disabled=!actionToken;
  b.title=actionToken?label:'Open the token URL printed by this orq dash run to enable actions';
  b.addEventListener('click',()=>{if(!confirmation||confirm(confirmation))action(name,args)});
  return b;
}
/** Units whose stop this page is asking about ('asking') or has sent ('stopping'), and the drawn Stop buttons. */
const stops=new Map(),stopButtons=new Map();
/** Stopping and offline pass by themselves, so they use aria-disabled: a disabled button would drop the focus. */
function paintStop(button,a,s){
  const name=a.display||a.agent||'agent',stopping=stops.get(a.unit)==='stopping'||(s.stopping||[]).includes(a.unit);
  const blocked=!(s.workspaces||[]).includes(a.workspace)?'Agent belongs to a workspace outside this dash':
    document.body.dataset.actions!=='enabled'?'Actions are disabled by --read-only':
    !actionToken?'Open the token URL printed by this orq dash run to enable actions':'';
  button.disabled=Boolean(blocked);
  button.setAttribute('aria-disabled',String(Boolean(blocked)||stopping||!online));
  button.textContent=stopping?'Stopping…':'Stop';
  button.setAttribute('aria-label',(stopping?'Stopping ':'Stop ')+name);
  button.title=blocked||(!online?'The dashboard is offline':stopping?'Waiting for the agent to stop':'Stop this agent');
}
function paintStops(){if(lastSnapshot)for(const {button,agent} of stopButtons.values())paintStop(button,agent,lastSnapshot)}
function stopButton(a,s){
  const button=el('button','action');button.type='button';button.dataset.stopUnit=a.unit;
  paintStop(button,a,s);
  button.addEventListener('click',()=>{if(!button.disabled&&online&&!(lastSnapshot?.stopping||[]).includes(a.unit))return stopAgent(a)});
  stopButtons.set(a.unit,{button,agent:a});
  return button;
}
async function stopAgent(a){
  if(stops.has(a.unit))return;
  stops.set(a.unit,'asking');
  try{
    const name=a.display||a.agent||'agent',run=a.issue+'/'+a.label;
    const note='Stop '+name+(a.title?' · '+a.title:'')+' ('+run+')?\\n\\nThere is no undo. Uncommitted work stays in the worktree.';
    if(!await confirmWork('agent.stop',{unit:a.unit},note))return;
    stops.set(a.unit,'stopping');paintStops();
    const result=await action('agent.stop',{unit:a.unit,confirm:true},true);
    toast(result?.outcome==='stopped'?'Stopped '+name+' · '+run+'.'+(result.dirty?' Uncommitted changes stay in the worktree.':''):
      result?.message||result?.error||result?.output||'Could not stop the agent');
    await Promise.allSettled([loadBoard(),loadInbox()]);
  }finally{stops.delete(a.unit);paintStops()}
}
const prevState=new Map();
function flash(node){if(!node)return;node.classList.remove('flash');void node.offsetWidth;node.classList.add('flash')}
function box(id){return document.querySelector('#'+id+' .cards')||document.querySelector('#'+id+' .scroll')}
function qbar(pct,level){const track=el('div','qbar'),fill=el('div','qfill lv-'+level);fill.style.width=Math.max(0,Math.min(100,pct??0))+'%';track.append(fill);return track}
function closeTail(){const unit=tailUnit;tailUnit=null;tailGeneration++;clearTimeout(tailTimer);tailTimer=null;document.getElementById('tail-panel').hidden=true;const button=[...document.querySelectorAll('[data-tail-unit]')].find(n=>n.dataset.tailUnit===unit);if(button)button.focus()}
function scheduleTail(generation,delay=2000){clearTimeout(tailTimer);tailTimer=setTimeout(()=>pollTail(generation),delay)}
async function pollTail(generation){if(!tailUnit||generation!==tailGeneration||tailBusy)return;tailBusy=true;const unit=tailUnit;let retry=true;try{const r=await fetch('/api/agents/'+encodeURIComponent(unit)+'/tail',{cache:'no-store'});if(r.status===404){if(generation===tailGeneration&&tailUnit===unit)document.getElementById('tail-notice').textContent='This agent is no longer available';retry=false;return}if(!r.ok)throw Error();const data=await r.json();if(generation!==tailGeneration||tailUnit!==unit)return;document.getElementById('tail-title').textContent='Agent tail · '+unit+' · '+data.state;document.getElementById('tail-notice').textContent=data.notice||'';const output=document.getElementById('tail-output'),bottom=output.scrollTop+output.clientHeight>=output.scrollHeight-4,scrollTop=output.scrollTop;output.textContent=data.text||'';if(bottom)output.scrollTop=output.scrollHeight;else output.scrollTop=scrollTop;if(data.state!=='running'&&data.state!=='idle'){retry=false;return}}catch{if(generation===tailGeneration)document.getElementById('tail-notice').textContent='Could not load agent output · retrying'}finally{tailBusy=false;if(tailUnit&&generation!==tailGeneration)pollTail(tailGeneration);else if(retry&&tailUnit===unit&&generation===tailGeneration)scheduleTail(generation)}}
function openTail(agent){tailUnit=agent.unit;tailGeneration++;const generation=tailGeneration;clearTimeout(tailTimer);const panel=document.getElementById('tail-panel');panel.hidden=false;panel.focus();document.getElementById('tail-title').textContent='Agent tail · '+agent.unit;document.getElementById('tail-notice').textContent='Loading…';document.getElementById('tail-output').textContent='';pollTail(generation)}

function renderQueue(s){const c=box('queue');c.replaceChildren();const q=s.queue||{holders:[],waiters:[]};
  const empty=!(q.holders||[]).length&&!(q.waiters||[]).length;
  document.getElementById('queue').classList.toggle('compact',empty);
  if(empty){c.append(el('span','muted','No tests in queue'));return}
  for(const [label,items] of [['Running',q.holders||[]],['Waiting',q.waiters||[]]]){
    if(!items.length)continue;
    c.append(el('div','muted',label+' · '+items.length));
    for(const x of items){const r=el('div','row');r.append(el('b','',x.label),el('span','muted',' · '+dur(x.secs)));c.append(r)}
  }}

function agentClass(state){return state==='running'?'st-run':state==='idle'?'st-idle':state==='ok'?'st-done':'st-fail'}
const endText={ok:'done',fail:'failed',killed:'killed',died:'died'};
function renderAgents(s){const active=document.activeElement,focusedUnit=active?.dataset?.tailUnit,focusedStop=active?.dataset?.stopUnit;const c=box('agents');c.replaceChildren();stopButtons.clear();const {live}=splitAgents(s.agents||[]),groups=new Map();
  document.getElementById('agents').classList.toggle('compact',!live.length);
  for(const a of live){const k=shortWorkspace(a.workspace)+' · '+(a.title||'No conductor');if(!groups.has(k))groups.set(k,[]);groups.get(k).push(a)}
  for(const [name,items] of groups){
    const head=el('div','group-head');head.append(el('span','',name),el('span','n','· '+items.length));
    const g=el('div','group'),grid=el('div','agent-grid');g.append(head,grid);
    for(const a of items){
      const cls=agentClass(a.state),card=el('div','agent '+cls),top=el('div','top');card.dataset.unit=a.unit;
      const head=document.createElementNS('http://www.w3.org/2000/svg','svg');head.setAttribute('viewBox','0 0 16 7');head.setAttribute('width','16');head.setAttribute('height','14');head.setAttribute('aria-hidden','true');tintOrc(head,campColorByName.get(a.agent)||0);const use=document.createElementNS('http://www.w3.org/2000/svg','use');use.setAttribute('href','#orc-head');head.append(use);
      top.append(el('span','dot'),head,el('b','',a.display||a.agent||'?',a.agent),el('span','muted model trunc',a.model||'',a.model));
      const quiet=a.state==='running'&&a.inactiveForMs!==undefined?' · no activity '+dur(Math.floor(a.inactiveForMs/1000)):'';
      const sub=el('div','sub',a.issue+'/'+a.label+(a.activity?' · '+a.activity:'')+quiet);
      const foot=el('div','foot'),secs=el('span','agent-state',a.state+' · '+dur(liveSecs(a.secs||0,a.state,Date.parse(s.at),Date.now(),online)));
      foot.append(secs);
      const actions=el('span','agent-actions'),tail=el('button','action','Tail');tail.type='button';tail.dataset.tailUnit=a.unit;tail.setAttribute('aria-label','Tail '+(a.display||a.agent||'agent'));const inScope=Array.isArray(s.workspaces)&&s.workspaces.includes(a.workspace);tail.disabled=!inScope;tail.title=inScope?'Tail agent output':'Agent belongs to a workspace outside this dash';tail.addEventListener('mousedown',event=>{if(event.button===0&&!tail.disabled){event.preventDefault();openTail(a)}});tail.addEventListener('click',event=>{if(event.detail===0&&!tail.disabled)openTail(a)});actions.append(tail,stopButton(a,s));foot.append(actions);
      if((s.fronts||[]).some(f=>f.unreviewed&&f.workspace===a.workspace&&f.name===a.issue))foot.append(el('span','pill unreviewed','Unreviewed'));
      card.append(top,sub,foot);
      if(prevState.get(a.unit)!==undefined&&prevState.get(a.unit)!==a.state)flash(card);
      prevState.set(a.unit,a.state);
      grid.append(card);
    }
    c.append(g);
  }
  if(!live.length)c.append(el('span','muted','No live agents'));
  if(focusedUnit){const button=[...c.querySelectorAll('[data-tail-unit]')].find(n=>n.dataset.tailUnit===focusedUnit);if(button)button.focus();else focusAgents()}
  if(focusedStop){const entry=stopButtons.get(focusedStop);if(entry)entry.button.focus();if(!entry||document.activeElement!==entry.button)focusAgents()}}
/** Where the focus goes when the card that held it is gone. */
function focusAgents(){document.getElementById('agents').focus({preventScroll:true})}

function renderEndedAgents(s){const c=box('ended-agents'),{ended}=splitAgents(s.agents||[]);c.replaceChildren();
  document.getElementById('ended-agents').classList.toggle('compact',!ended.length);
  if(!ended.length){c.append(el('span','muted','No ended agents')); return}
  const d=el('details','ended');d.open=endedOpen;d.addEventListener('toggle',()=>{endedOpen=d.open});
  d.append(el('summary','muted',ended.length+' ended in the last 24h'));
  for(const a of ended){const r=el('div','row'),state=runState(a),st=endText[state]||state;
    r.append(el('b','',a.issue+'/'+a.label),el('span','muted',' · '+(a.display||a.agent||'?')+' · '),
      el('span',state==='ok'||state==='stopped'?'':'text-err',st),el('span','muted',' · '+dur(a.age||0)+' ago'));d.append(r)}
  c.append(d)}

function tintOrc(node,slot){
  node.classList.add('camp-orc-sprite');
  node.style.setProperty('--orc-hue',String((165+slot*22)%360));
}
function campSvg(id,scale,cls,slot,muted){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 16 12');
  svg.setAttribute('width',String(16*scale));
  svg.setAttribute('height',String(12*scale));
  svg.setAttribute('class','orc-art '+cls);
  svg.setAttribute('aria-hidden','true');
  tintOrc(svg,slot);
  if(muted)svg.dataset.orcTone='muted';
  const use=document.createElementNS('http://www.w3.org/2000/svg','use');
  use.setAttribute('href','#'+id);
  svg.append(use);
  return svg;
}
/** Updates keyed camp nodes in place and rebuilds only when the sprite kind or scale changes. */
function renderCamp(s){
  const camp=document.getElementById('camp'),host=document.getElementById('camp-orcs'),items=campOrcs(s),compact=campNarrow||items.length>9;
  campColorByName.clear();
  for(const item of items)campColorByName.set(item.name,item.slot);
  camp.classList.toggle('compact',compact);camp.classList.toggle('offline',!online);
  const keep=new Set(items.map(item=>item.name));
  for(const [name,entry] of campNodes){
    if(!keep.has(name)){entry.node.remove();campNodes.delete(name)}
  }
  const desired=[];
  for(const [index,item] of items.entries()){
    const kind=item.state==='off'?'tent':item.state==='working'?'working':'ready',scale=compact?3:5;
    let entry=campNodes.get(item.name);
    if(!entry){
      entry={node:el('li','camp-orc'),kind:'',scale:0,name:'',text:'',title:undefined,state:'',slot:-1};
      campNodes.set(item.name,entry);
    }
    const node=entry.node;
    tintOrc(node,item.slot);
    if(entry.kind!==kind||entry.scale!==scale){
      const frame=el('span','orc-frame');
      if(kind==='tent')frame.append(campSvg('orc-tent',scale,'orc-tent',item.slot,true));
      else if(kind==='working'){frame.append(campSvg('orc-up',scale,'orc-up',item.slot,false),campSvg('orc-down',scale,'orc-down',item.slot,false))}
      else frame.append(campSvg('orc-ready',scale,'orc-ready',item.slot,false));
      if(node.children.length){
        const previous=node.children[0];
        node.insertBefore(frame,previous);
        previous.remove();
      }else node.append(frame);
      entry.kind=kind;entry.scale=scale;
    } else {
      for(const sprite of node.querySelectorAll('.orc-art'))tintOrc(sprite,item.slot);
      if(kind==='tent')for(const sprite of node.querySelectorAll('.orc-art'))sprite.dataset.orcTone='muted';
    }
    node.dataset.state=item.state;
    if(entry.name!==item.name){
      let nameNode=node.querySelectorAll('.camp-name')[0];
      if(!nameNode){nameNode=el('span','camp-name');node.append(nameNode)}
      nameNode.textContent=item.name;nameNode.title=item.name;entry.name=item.name;
    }
    if(entry.text!==item.text||entry.title!==item.title){
      let textNode=node.querySelectorAll('.camp-state')[0];
      if(!textNode){textNode=el('span','camp-state');node.append(textNode)}
      textNode.textContent=item.text;textNode.title=item.title||'';entry.text=item.text;entry.title=item.title;
    }
    entry.state=item.state;entry.slot=item.slot;
    desired.push(node);
    if(host.children[index]!==node)host.insertBefore(node,host.children[index]||null);
  }
}

let inboxMoreOpen=false;
let inboxDrawn;
const inboxAges=new Map(),inboxAnswers=new Map();

/** Keep the disclosure by event ID so its open state, text and in-flight load survive a redraw. */
function inboxAnswer(e){
  const previous=inboxAnswers.get(e.id);
  if(previous&&previous.issue===e.issue&&previous.file===e.answer)return previous.details;
  const details=el('details','issue-answer'),summary=el('summary','',e.answer),body=el('pre','muted','Open to load answer…');
  summary.dataset.inboxAnswer=e.id;
  details.append(summary,body);
  let loading=false,loaded=false;
  details.addEventListener('toggle',async()=>{
    if(!details.open||loading||loaded)return;
    loading=true;
    body.textContent='Loading…';
    try{
      const r=await fetch('/api/issues/'+encodeURIComponent(e.issue)+'/answer?file='+encodeURIComponent(e.answer),{cache:'no-store'});
      if(!r.ok)throw Error();
      body.textContent=await r.text();
      loaded=true;
    }catch{body.textContent='Answer unavailable'}
    finally{loading=false}
  });
  inboxAnswers.set(e.id,{issue:e.issue,file:e.answer,details,summary});
  return details;
}

function inboxRow(e){
  const row=el('div','row'+(e.loud?' text-err':'')),age=el('span','muted',dur(e.age)+' ago');
  inboxAges.set(e.id,age);
  const context=[e.issue,e.title,e.owner].filter(Boolean).join(' · ');
  row.append(el('b','',e.kind),el('span',e.loud?'text-err':'muted',' · '+e.status),
    el('span','muted',context?' · '+context+' · ':' · '),age,el('span','muted',' · '+e.state));
  if(e.issue&&e.answer)row.append(inboxAnswer(e));
  return row;
}

/** Redraw only when something other than age changes. */
function renderInbox({events,total}){
  const drawn=JSON.stringify([total,events.map(({age,...e})=>e)]);
  if(drawn===inboxDrawn){
    for(const e of events)inboxAges.get(e.id).textContent=dur(e.age)+' ago';
    return;
  }
  inboxDrawn=drawn;
  const c=box('inbox'),active=document.activeElement,focusedMore=active?.dataset?.inboxToggle,focusedAnswer=active?.dataset?.inboxAnswer;
  const answers=new Set(events.filter(e=>e.issue&&e.answer).map(e=>e.id));
  for(const id of inboxAnswers.keys())if(!answers.has(id))inboxAnswers.delete(id);
  inboxAges.clear();
  c.replaceChildren();
  if(!events.length){c.append(el('div','muted','Nothing waiting'));return}
  for(const e of events.slice(0,10))c.append(inboxRow(e));
  if(total>events.length)c.append(el('div','muted','Showing '+events.length+' of '+total+' events'));
  let more;
  if(events.length>10){
    const rest=el('details','ended');
    more=el('summary','muted');
    more.dataset.inboxToggle='more';
    rest.open=inboxMoreOpen;
    const label=()=>{more.textContent=rest.open?'Hide remaining':'Show '+(events.length-10)+' more'};
    label();
    rest.addEventListener('toggle',()=>{
      if(!rest.isConnected)return;
      inboxMoreOpen=rest.open;
      label();
    });
    rest.append(more);
    for(const e of events.slice(10))rest.append(inboxRow(e));
    c.append(rest);
  }
  if(focusedMore)more?.focus();
  else if(focusedAnswer){
    const summary=inboxAnswers.get(focusedAnswer)?.summary;
    summary?.focus();
    if(document.activeElement!==summary)more?.focus();
  }
}

function tickAgents(){if(!online||!lastSnapshot)return;const at=Date.parse(lastSnapshot.at),now=Date.now();for(const a of lastSnapshot.agents||[]){const card=[...document.querySelectorAll('.agent[data-unit]')].find(n=>n.dataset.unit===a.unit),state=card?.querySelector('.agent-state');if(state)state.textContent=a.state+' · '+dur(liveSecs(a.secs||0,a.state,at,now,online))}}

${hordeRows}
${hordeSteps}
${hordeUndo}
${hordeSame}
const hordeBusy=new Set(),hordeNodes=new Map(),hordeSubNodes=new Map();
let showHordeCli=false;
function hordeReset(q, kind) {
  const seconds = kind === '5h' ? q.reset5h : q.resetWeek;
  if (!seconds) return '';
  return new Date(seconds * 1000).toLocaleString([], {
    weekday: kind === 'week' ? 'short' : undefined,
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}
function hordeMeter(cell, quota, kind) {
  if (!quota) { delete cell.dataset.level; cell.textContent = 'no quota data'; return; }
  const value = String(kind === '5h' ? quota.five : quota.week);
  const level = quotaLevel(value), previous = cell.dataset.level;
  if (previous && previous !== level) flash(cell);
  cell.dataset.level = level;
  cell.replaceChildren(qbar(pctOf(value), level));
  const reset = hordeReset(quota, kind);
  const narrow = window.matchMedia && window.matchMedia('(max-width:620px)').matches;
  const reading = narrow ? quotaMetric(kind, value) : quotaMetric('', value).trim();
  cell.append(el('div', 'horde-meta', reading + (reset ? ' · resets ' + reset : '')));
}
function hordeStateText(row) {
  if (row.kind === 'orphan') return 'no agent uses it';
  let label = row.state;
  if (row.state === 'blocked') {
    const block = row.blocks.reduce((latest, item) => !latest || item.until > latest.until ? item : latest, undefined);
    label = 'blocked' + (block ? ' until ' + new Date(block.until * 1000).toLocaleString([], { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '') +
      (block && block.reason ? ' · ' + block.reason : '');
  }
  if (row.parent) label += ' · agent ' + row.parent;
  return label;
}
function hordeToast(text, undo, rowKey) {
  const box = document.getElementById('toast');
  const oldUndoKey = document.activeElement?.dataset?.hordeUndoKey;
  clearTimeout(toastTimer);
  box.onmouseenter = box.onmouseleave = box.onfocusin = box.onfocusout = null;
  box.replaceChildren(el('span', '', text));
  box.style.display = 'block';
  if (undo) {
    const button = el('button', 'action', 'Undo');
    button.type = 'button';
    button.dataset.hordeUndoKey = rowKey;
    button.addEventListener('click', undo);
    box.append(document.createTextNode(' '), button);
  }
  let left = 10000, started = Date.now(), held = false;
  const stop = () => {
    if (held) return;
    held = true;
    left -= Date.now() - started;
    clearTimeout(toastTimer);
  };
  const resume = () => {
    if (box.matches(':hover') || box.contains(document.activeElement)) return;
    held = false;
    started = Date.now();
    toastTimer = setTimeout(() => {
      if (!box.matches(':hover') && !box.contains(document.activeElement)) box.style.display = 'none';
    }, left);
  };
  box.onmouseenter = stop;
  box.onmouseleave = resume;
  box.onfocusin = stop;
  box.onfocusout = resume;
  toastTimer = setTimeout(() => {
    if (!box.matches(':hover') && !box.contains(document.activeElement)) box.style.display = 'none';
  }, left);
  if (oldUndoKey) hordeNodes.get(oldUndoKey)?.select?.focus();
}
function rowFor(snapshot, key) { return hordeRows(snapshot).find(row => row.key === key); }
function desiredState(row, choice) {
  if (choice === 'on') return row.entries.every(entry => !entry.off) && row.blocks.length === 0;
  if (choice === 'off') return row.entries.length > 0 &&
    (row.kind === 'merged' ? row.entries[0].off : row.entries.every(entry => entry.off)) && row.blocks.length === 0;
  return row.blocks.some(block => block.name === row.blockName) && row.entries.every(entry => !entry.off);
}
function statusDetail(row) { return row ? row.state + (row.parent ? ' · agent ' + row.parent : '') : 'row missing'; }
async function freshHordeBoard() {
  const response = await fetch('/api/board', { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
  if (!response.ok) throw Error('Board refresh failed');
  return response.json();
}
async function runHordeSteps(steps) {
  const output = [];
  for (const step of steps) {
    const result = await action(step.action, step.args, true);
    if (result && result.output) output.push(result.output);
    if (!result || !result.ok) return { failure: result && (result.output || result.error) || 'Action failed', output: output.join('\\n') };
  }
  return { output: output.join('\\n') };
}
async function hordeChange(key, choice, node) {
  if (hordeBusy.has(key)) return;
  const before = node.row;
  hordeBusy.add(key);
  try {
    const outcome = await runHordeSteps(hordeSteps(before, choice));
    let snapshot;
    try {
      snapshot = await freshHordeBoard();
      update(snapshot, key);
    } catch (error) { toast('Action ran, but board refresh failed: ' + error.message); return; }
    const after = rowFor(snapshot, key);
    if (outcome.failure) { toast('Failed: ' + outcome.failure + ' · real state: ' + statusDetail(after)); return; }
    if (!after || !desiredState(after, choice)) {
      toast('Change did not take effect · real state: ' + statusDetail(after) + (outcome.output ? ' · ' + outcome.output : ''));
      return;
    }
    const peers = after.sharedWith.length ? ' · also affects ' + after.sharedWith.join(', ') : '';
    hordeToast('Updated · ' + statusDetail(after) + peers, () => hordeUndoClick(key, before, after), key);
  } finally { hordeBusy.delete(key); }
}
async function hordeUndoClick(key, before, after) {
  if (hordeBusy.has(key)) return;
  hordeBusy.add(key);
  try {
    const currentSnapshot = await freshHordeBoard(), current = rowFor(currentSnapshot, key);
    if (!current || !hordeSame(after, current)) {
      update(currentSnapshot, key);
      toast('Changed meanwhile, nothing undone');
      return;
    }
    const nowSecs = Math.floor(Date.now() / 1000), steps = hordeUndo(before, current, nowSecs);
    const outcome = await runHordeSteps(steps), snapshot = await freshHordeBoard();
    update(snapshot, key);
    const restored = rowFor(snapshot, key);
    const expected = { ...before, blocks: before.blocks.filter(block => block.until > nowSecs).map(block =>
      steps.some(step => step.action === 'block' && step.args.name === block.name) ? { ...block, until: Math.ceil(block.until / 60) * 60 } : block) };
    if (outcome.failure) { toast('Undo failed: ' + outcome.failure + ' · real state: ' + statusDetail(restored)); return; }
    if (!restored || !hordeSame(expected, restored)) {
      toast('Undo did not take effect · real state: ' + statusDetail(restored) + (outcome.output ? ' · ' + outcome.output : ''));
      return;
    }
    toast('Undo complete · ' + statusDetail(restored));
  } catch (error) { toast('Undo failed: ' + (error.message || 'dashboard offline')); }
  finally { hordeBusy.delete(key); }
}
function hordeOptions(select, row) {
  const options = [];
  if (row.state === 'blocked') {
    const block = row.blocks.reduce((latest, item) => !latest || item.until > latest.until ? item : latest, undefined);
    options.push(['blocked', 'Blocked until ' + new Date(block.until * 1000).toLocaleString([], { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }), true]);
  }
  const hasReset = Boolean((row.line && (row.line.reset5h || row.line.resetWeek)) || row.subs.some(q => q.reset5h || q.resetWeek));
  options.push(['on', 'On', false], ['quota', 'Off until quota reset', !hasReset], ['day', 'Off for 1 day', false], ['off', 'Off', false]);
  const value = row.state === 'blocked' ? 'blocked' : row.state === 'off' ? 'off' : 'on';
  if (select.dataset.options === JSON.stringify(options) && select.value === value) return;
  select.replaceChildren();
  for (const [key, label, disabled] of options) {
    const option = el('option', '', label);
    option.value = key;
    option.disabled = disabled;
    select.append(option);
  }
  select.value = value;
  select.dataset.options = JSON.stringify(options);
}
function commandButton(entry, key, node) {
  let button = node.commands.get(key);
  if (!button) {
    button = el('button', 'horde-cmd');
    button.type = 'button';
    button.addEventListener('click', () => navigator.clipboard?.writeText(button.dataset.command).then(() => flash(button), () => {}));
    node.commands.set(key, button);
  }
  button.textContent = entry.command;
  button.dataset.command = entry.command;
  button.setAttribute('aria-label', 'Copy command: ' + entry.command);
  return button;
}
function makeHordeNode(row) {
  const tr = el('tr'), cells = Array.from({ length: 5 }, () => el('td'));
  if (row.kind === 'account') tr.className = 'horde-account';
  let select;
  if (row.kind !== 'orphan') {
    select = el('select');
    select.setAttribute('aria-label', 'Control ' + (row.kind === 'account' ? row.entries[0].agent + ' ' : '') + row.name);
    select.addEventListener('change', () => hordeChange(row.key, select.value, hordeNodes.get(row.key)));
    select.addEventListener('blur', () => {
      const current = hordeNodes.get(row.key);
      if (current) hordeOptions(current.select, current.row);
    });
    cells[4].append(select);
  }
  const name = el('span', 'horde-name'), commandBox = el('div', 'horde-commands');
  cells[0].append(name, commandBox);
  tr.append(...cells);
  return { tr, cells, select, row, name, commandBox, commands: new Map(), subNodes: new Map() };
}
function renderHorde(snapshot, forceKey) {
  const body = document.querySelector('#horde tbody'), rows = hordeRows(snapshot), desired = [];
  for (const row of rows) {
    let node = hordeNodes.get(row.key);
    if (!node) { node = makeHordeNode(row); hordeNodes.set(row.key, node); }
    node.row = row;
    node.tr.className = row.kind === 'account' ? 'horde-account' : '';
    node.name.textContent = row.name + (row.line && row.line.off ? ' (off)' : '');
    hordeMeter(node.cells[1], row.line, '5h');
    hordeMeter(node.cells[2], row.line, 'week');
    node.cells[3].textContent = hordeStateText(row);
    node.cells[3].className = row.kind === 'orphan' ? 'muted' : row.state === 'on' ? 'level-ok' : row.state === 'blocked' ? 'level-warn' : 'text-err';
    if (row.line && row.line.note) node.cells[3].append(el('div', 'muted', row.line.note));
    if (row.sharedWith.length) node.cells[3].append(el('div', 'horde-shared', 'Block also affects ' + row.sharedWith.join(', ')));
    if (node.select) {
      node.select.disabled = !actionToken;
      node.select.title = node.select.disabled ?
        (document.body.dataset.actions !== 'enabled' ? 'Actions are disabled by --read-only' : 'Open the token URL printed by this orq dash run to enable actions') : '';
      if (document.activeElement !== node.select || forceKey === row.key) hordeOptions(node.select, row);
    }
    const commandKeys = new Set(), seenCommands = new Set();
    if (showHordeCli) {
      for (const entry of row.entries) {
        const source = (snapshot.roster || []).find(item => item.agent === entry.agent && (item.account || undefined) === entry.account);
        if (!source) continue;
        if (seenCommands.has(source.command)) continue;
        seenCommands.add(source.command);
        const identity = entry.agent + ':' + (entry.account || '');
        commandKeys.add(identity);
        const command = commandButton(source, identity, node);
        if (command.parentNode !== node.commandBox) node.commandBox.append(command);
      }
    } else node.commandBox.hidden = true;
    if (showHordeCli) node.commandBox.hidden = false;
    for (const [identity, button] of node.commands) if (!commandKeys.has(identity)) { button.remove(); node.commands.delete(identity); }
    desired.push(node.tr);
    for (const sub of row.subs) {
      const subKey = row.key + '|' + sub.name;
      let subNode = hordeSubNodes.get(subKey);
      if (!subNode) {
        subNode = el('tr', 'horde-sub');
        subNode.dataset.subKey = subKey;
        for (let i = 0; i < 5; i++) subNode.append(el('td'));
        hordeSubNodes.set(subKey, subNode);
      }
      subNode.cells[0].textContent = sub.name + (sub.off ? ' (off)' : '');
      hordeMeter(subNode.cells[1], sub, '5h');
      hordeMeter(subNode.cells[2], sub, 'week');
      subNode.cells[3].textContent = sub.note || '';
      subNode.cells[3].className = sub.note ? 'muted' : '';
      subNode.cells[4].textContent = '';
      desired.push(subNode);
    }
  }
  for (const [key, node] of hordeNodes) if (!rows.some(row => row.key === key)) { node.tr.remove(); hordeNodes.delete(key); }
  const desiredSubKeys = new Set(rows.flatMap(row => row.subs.map(sub => row.key + '|' + sub.name)));
  for (const [key, node] of hordeSubNodes) if (!desiredSubKeys.has(key)) { node.remove(); hordeSubNodes.delete(key); }
  for (let index = 0; index < desired.length; index++) {
    const node = desired[index], current = body.children[index] ?? null;
    if (current !== node) body.insertBefore(node, current);
  }
  if (!(snapshot.roster || []).length) {
    let empty = document.getElementById('horde-empty');
    if (!empty) { empty = el('div', 'muted', 'No agents configured'); empty.id = 'horde-empty'; body.parentNode.after(empty); }
  } else document.getElementById('horde-empty')?.remove();
}

function renderCi(s){const c=box('ci');c.replaceChildren();const entries=(s.ci&&s.ci.entries)||[];
  document.getElementById('ci').classList.toggle('compact',!entries.length);
  const rank=state=>state==='failed'?0:state==='pending'?1:state==='passed'?2:3;
  for(const e of entries.slice().sort((a,b)=>rank(a.state)-rank(b.state))){const r=el('div','row'),state=String(e.state||'unknown');
    r.append(el('b','',e.issue+' · '+(e.repo||'')),el('span',state==='failed'?'text-err':'muted',' · '+state));c.append(r)}
  if(!entries.length)c.append(el('span','muted',s.ci&&s.ci.age===undefined?'Collecting…':'No CI data'))}

const COL_TITLE={Rounds:'Fix/review iterations on the same front; blank for impl rows',Approved:"Review's verdict rate; blank for fix/review rows"};
let scoreboardDrawnSig=null;
/** Redraws the full scoreboard table (inside its dialog) only when the rows actually changed. */
function drawStats(rows){
  const sig=JSON.stringify(rows);
  if(sig===scoreboardDrawnSig)return;
  scoreboardDrawnSig=sig;
  const scoreboard=box('scoreboard-dialog');scoreboard.replaceChildren();
  const table=el('table');table.id='scoreboard';const head=el('tr');
  for(const h of ['Role','Agent','Model','Runs','Rounds','OK %','Approved','Minutes'])head.append(el('th','',h,COL_TITLE[h]));
  table.append(head);
  for(const x of rows){
    const r=el('tr'),cols=scoreCols(x.role);
    r.append(el('td','',x.role),el('td','trunc',x.display||x.agent,x.agent),el('td','trunc',x.model,x.model),el('td','',String(x.n)),
      el('td','',!cols.rounds||x.rounds==null?'—':String(x.rounds)),el('td','',x.ok+'%'));
    const apprCell=el('td');
    if(!cols.approved||x.approved==null)apprCell.append(el('span','muted','—'));
    else{const wrap=el('div','apprcell'),track=el('div','apprbar'),fill=el('div','apprfill');
      fill.style.width=Math.max(0,Math.min(100,x.approved))+'%';track.append(fill);wrap.append(track,el('span','',x.approved+'%'));apprCell.append(wrap)}
    r.append(apprCell,el('td','',x.min==null?'—':String(x.min)));
    table.append(r);
  }
  if(!rows.length)scoreboard.append(el('div','muted','No runs yet'));else scoreboard.append(table)}

function renderScoreSummary(rows){
  const s=scoreboardSummary(rows);
  document.querySelector('#score-summary .score-line').textContent=
    'Runs '+s.runs+' · OK '+(s.okPct===null?'—':s.okPct+'%')+' · Approved '+(s.approvedPct===null?'—':s.approvedPct+'%')+' (7 days)';
}

const REASON_LABEL={'ci-failed':'CI red','verify-failed':'Verify failed','changes-requested':'Changes requested','pending-decisions':'Pending decision','unreviewed':'Unreviewed'};
const issueKey=(ws,id)=>JSON.stringify([ws,id]);
function cardEntry(ws,id){
  const key=issueKey(ws,id);
  let entry=issueCache.get(key);
  if(!entry){entry={card:el('div','issue-card'),ui:{moreFrontsOpen:false,moreDecisionsOpen:false},focusables:new Map(),answers:new Map(),sig:null,ageNode:null};issueCache.set(key,entry)}
  return entry;
}
function issueBusy(issue,board){return Boolean(board)&&(board.agents||[]).some(a=>a.state==='running'&&a.workspace===issue.workspace&&a.issue===issue.id)}

/** The front's answer disclosure, cached on the card's entry by front and answer file so a rebuild reuses the
 *  very same node: an open answer keeps its loaded text instead of reverting to "Open to load answer…" and
 *  re-fetching (setting 'open' on a fresh node never fires its own 'toggle', so a recreated node would stay
 *  empty). A failed load can be retried by reopening. */
function frontAnswer(entry,issue,f){
  const cached=entry.answers.get(f.worktree);
  if(cached&&cached.file===f.answer)return cached;
  const details=el('details','issue-answer'),summary=el('summary','',f.answer),body=el('pre','muted','Open to load answer…');
  details.append(summary,body);
  let loading=false,loaded=false;
  details.addEventListener('toggle',async()=>{
    if(!details.open||loading||loaded)return;
    loading=true;body.textContent='Loading…';
    try{
      const r=await fetch('/api/issues/'+encodeURIComponent(issue.id)+'/answer?file='+encodeURIComponent(f.answer),{cache:'no-store'});
      if(!r.ok)throw Error();
      body.textContent=await r.text();loaded=true;
    }catch{body.textContent='Answer unavailable'}
    finally{loading=false}
  });
  const value={file:f.answer,details,summary,body};
  entry.answers.set(f.worktree,value);
  return value;
}

/** One front's row. Every focusable control is registered under a stable key (control name + front), so the card
 *  builder can restore focus to it by key after a rebuild — one mechanism for every control, not just the answer
 *  and "more fronts" disclosures. */
function frontRow(issue,f,entry,register){
  const row=el('div','front-row'),title=el('div','front-title');title.append(el('b','',f.branch||shortWorkspace(f.worktree)),el('span','issue-meta',f.head?f.head.slice(0,10):''));
  if(f.level)title.append(el('span','level-'+f.level,'Rounds '+(f.rounds??0)+'/'+(f.max??'?')));
  if(f.verify)title.append(el('span',f.verify.result==='pass'?'pill':'pill unreviewed','Verify · '+f.verify.result+(f.verify.at?' · '+new Date(f.verify.at).toLocaleString():'')));
  if(f.review)title.append(el('span',f.review.verdict==='approved'?'pill':'pill unreviewed','Review · '+f.review.verdict+' · '+f.review.agent));
  if(f.unreviewed)title.append(el('span','pill unreviewed','Unreviewed'));
  const unavailable=f.actionUnavailable||{};
  const verifyBtn=workButton('Verify','verify',{id:issue.id,workspace:issue.workspace,front:f.worktree},unavailable.verify);
  const repickBtn=workButton('Re-pick reviewer','review.repick',{id:issue.id,workspace:issue.workspace,front:f.worktree},unavailable.repick);
  const resumeBtn=workButton('Resume…','agent.resume',{id:issue.id,workspace:issue.workspace,front:f.worktree},unavailable.resume);
  register('verify:'+f.worktree,verifyBtn);register('repick:'+f.worktree,repickBtn);register('resume:'+f.worktree,resumeBtn);
  title.append(verifyBtn,repickBtn,resumeBtn);
  row.append(title);const meta=el('div','front-details');const path=el('code','trunc',f.worktree,f.worktree);path.style.maxWidth='min(72vw,800px)';path.title=f.worktree;
  const copy=el('button','action','Copy path');copy.type='button';copy.addEventListener('click',()=>navigator.clipboard.writeText(f.worktree));register('copy:'+f.worktree,copy);meta.append(path,copy);
  if(f.pr!==undefined){const repo=(issue.githubRepo||'');if(repo){const a=el('a','','PR #'+f.pr);a.href='https://github.com/'+repo+'/pull/'+encodeURIComponent(f.pr);a.target='_blank';a.rel='noreferrer';register('pr:'+f.worktree,a);meta.append(a)}else meta.append(el('span','','PR #'+f.pr));if(f.ciState)meta.append(el('span','issue-meta','CI · '+f.ciState))}
  row.append(meta);
  if(f.answer){
    const answer=frontAnswer(entry,issue,f);
    register('answer:'+f.worktree,answer.summary);
    row.append(answer.details);
  }
  return row;
}

/** Rebuilds one issue card's content, restoring focus by a stable key (control + front, or "release"/"more")
 *  if it held focus before the rebuild. Pending decisions list their text (first 3, the rest collapsed); when
 *  they are the card's only reason, every front collapses too, since none of them is individually the cause. */
function renderIssueCardInto(entry,issue,busy,group,keep){
  const active=document.activeElement,inCard=entry.card.contains(active);
  const focusKey=inCard?active?.dataset?.focusKey:undefined;
  const focusables=new Map();
  const register=(key,node)=>{node.dataset.focusKey=key;focusables.set(key,node)};
  const card=entry.card;card.replaceChildren();
  const head=el('div','issue-head');
  head.append(el('b','',issue.name),el('span','issue-meta',shortWorkspace(issue.workspace)));
  if(issue.owner){
    head.append(el('span','issue-meta','Owner · '+issue.owner));
    const release=actionButton('Release claim','claim.release',{id:issue.id,workspace:issue.workspace},
      'Release '+issue.name+' in '+shortWorkspace(issue.workspace)+'? Current owner: '+issue.owner);
    register('release',release);head.append(release);
  }
  const ageNode=el('span','issue-meta',issue.age?dur(issue.age/1000)+' ago':'');entry.ageNode=ageNode;head.append(ageNode);
  if(group==='active'&&busy)head.append(el('span','issue-meta','agent working'));
  card.append(head);
  if(issue.plan&&issue.plan.title)card.append(el('div','issue-meta',issue.plan.title));
  const reasons=issueTriage(issue,busy,keep).reasons;
  if(reasons.length){const pills=el('div','');for(const r of reasons)pills.append(el('span','pill unreviewed',REASON_LABEL[r]));card.append(pills)}
  const decisions=(issue.plan&&issue.plan.pendingDecisions)||[];
  const showDecisions=reasons.includes('pending-decisions')&&decisions.length>0;
  if(showDecisions){
    const list=el('div','issue-meta');
    for(const text of decisions.slice(0,3))list.append(el('div','',text));
    card.append(list);
    if(decisions.length>3){
      const d=el('details','ended'),summary=el('summary','muted',(decisions.length-3)+' more');
      d.open=entry.ui.moreDecisionsOpen;
      d.addEventListener('toggle',()=>{entry.ui.moreDecisionsOpen=d.open});
      register('decisions',summary);d.append(summary);
      for(const text of decisions.slice(3))d.append(el('div','',text));
      card.append(d);
    }
  }
  const fronts=issue.fronts||[];
  if(!fronts.length&&!showDecisions)card.append(el('div','issue-meta','No fronts recorded'));
  const flagged=fronts.filter(f=>frontReasons(f,busy).length),rest=fronts.filter(f=>!frontReasons(f,busy).length);
  for(const f of flagged)card.append(frontRow(issue,f,entry,register));
  if(rest.length){
    const collapse=flagged.length>0||reasons.length>0;
    if(collapse){
      const d=el('details','ended');d.open=entry.ui.moreFrontsOpen;
      const label=flagged.length?rest.length+' more front'+(rest.length===1?'':'s'):rest.length+' front'+(rest.length===1?'':'s');
      const summary=el('summary','muted',label);
      register('more',summary);
      d.addEventListener('toggle',()=>{entry.ui.moreFrontsOpen=d.open});
      d.append(summary);
      for(const f of rest)d.append(frontRow(issue,f,entry,register));
      card.append(d);
    } else for(const f of rest)card.append(frontRow(issue,f,entry,register));
  }
  const frontKeys=new Set(fronts.map(f=>f.worktree));
  for(const key of [...entry.answers.keys()])if(!frontKeys.has(key))entry.answers.delete(key);
  entry.focusables=focusables;
  if(focusKey)focusables.get(focusKey)?.focus();
}

let lastActionCount=0,lastPendingTotal=0,lastKeep=86400000;
const groupLists={active:[],ended:[],stale:[]};
let groupEls=null,moreButton=null;
function ensureGroupEls(){
  if(groupEls)return groupEls;
  const host=document.querySelector('#issues .issue-groups');
  const make=name=>{
    const d=el('details');d.open=groupOpen[name];
    const summary=el('summary','muted','');
    d.addEventListener('toggle',()=>{groupOpen[name]=d.open;if(d.open)populateGroup(name)});
    d.append(summary);host.append(d);
    return {details:d,summary};
  };
  groupEls={active:make('active'),ended:make('ended'),stale:make('stale')};
  return groupEls;
}
/** The "Show N more"/"Show fewer" button, created once and kept — recreating it on every 3s render would
 *  drop its focus, so only its text and visibility change. */
function ensureMoreButton(){
  if(moreButton)return moreButton;
  moreButton=el('button','action','');moreButton.type='button';moreButton.hidden=true;
  moreButton.addEventListener('click',()=>{actionExpanded=!actionExpanded;renderIssuesSection()});
  document.querySelector('#issues .issues-more').append(moreButton);
  return moreButton;
}
function populateGroup(name){
  const g=groupEls[name],list=groupLists[name];
  const desired=list.map(it=>{
    const entry=cardEntry(it.issue.workspace,it.issue.id);
    const {age,...rest}=it.issue;const sig=JSON.stringify(rest)+'|'+it.busy+'|'+it.group;
    if(entry.sig!==sig){renderIssueCardInto(entry,it.issue,it.busy,it.group,lastKeep);entry.sig=sig}
    else if(entry.ageNode)entry.ageNode.textContent=it.issue.age?dur(it.issue.age/1000)+' ago':'';
    return entry.card;
  });
  for(let i=0;i<desired.length;i++){const current=g.details.children[i+1]??null;if(current!==desired[i])g.details.insertBefore(desired[i],current)}
  while(g.details.children.length>desired.length+1)g.details.children[g.details.children.length-1].remove();
}

/** Groups and renders the Issues section: 'action' cards open (first 10, "Show N more" kept), the rest in three
 *  collapsed groups whose cards are only built once opened. Cards are cached by workspace+id and only rebuilt when
 *  their own data (besides 'age') changed, so open answers, open "more fronts" and focus survive a refresh. */
function renderIssuesSection(){
  if(!lastIssues)return;
  const activeElement=document.activeElement;
  let focusedKey;
  for(const [key,entry] of issueCache)if(entry.card.contains(activeElement)){focusedKey=key;break}
  const keep=(lastIssues.retentionHours||24)*3600000;lastKeep=keep;
  const items=(lastIssues.issues||[]).map(issue=>{const busy=issueBusy(issue,lastSnapshot);return {issue,busy,...issueTriage(issue,busy,keep)}});
  const groups={action:[],active:[],ended:[],stale:[],hidden:[]};
  for(const it of items)groups[it.group].push(it);
  groups.action.sort((a,b)=>compareAction({reasons:a.reasons,age:a.issue.age},{reasons:b.reasons,age:b.issue.age}));
  lastActionCount=groups.action.length;
  lastPendingTotal=groups.action.reduce((sum,it)=>sum+((it.issue.plan&&it.issue.plan.pendingDecisions)||[]).length,0);
  const liveKeys=new Set(items.map(it=>issueKey(it.issue.workspace,it.issue.id)));
  for(const key of [...issueCache.keys()])if(!liveKeys.has(key))issueCache.delete(key);

  const cardsBox=box('issues');
  if(!groups.action.length)cardsBox.replaceChildren(el('div','muted','Nothing needs action'));
  else{
    const shown=actionExpanded?groups.action:groups.action.slice(0,10);
    const desired=shown.map(it=>{
      const entry=cardEntry(it.issue.workspace,it.issue.id);
      const {age,...rest}=it.issue;const sig=JSON.stringify(rest)+'|'+it.busy+'|'+it.group;
      if(entry.sig!==sig){renderIssueCardInto(entry,it.issue,it.busy,it.group,keep);entry.sig=sig}
      else if(entry.ageNode)entry.ageNode.textContent=it.issue.age?dur(it.issue.age/1000)+' ago':'';
      return entry.card;
    });
    for(let i=0;i<desired.length;i++){const current=cardsBox.children[i]??null;if(current!==desired[i])cardsBox.insertBefore(desired[i],current)}
    while(cardsBox.children.length>desired.length)cardsBox.children[cardsBox.children.length-1].remove();
  }
  const moreBtn=ensureMoreButton();
  if(groups.action.length>10){
    moreBtn.hidden=false;
    moreBtn.textContent=actionExpanded?'Show fewer':'Show '+(groups.action.length-10)+' more';
  } else moreBtn.hidden=true;

  groupLists.active=groups.active;groupLists.ended=groups.ended;groupLists.stale=groups.stale;
  const g=ensureGroupEls();
  g.active.summary.textContent=groups.active.length+' other active issue'+(groups.active.length===1?'':'s');
  g.active.details.hidden=!groups.active.length;
  g.ended.summary.textContent=groups.ended.length+' ended in the last '+Math.round(keep/3600000)+'h';
  g.ended.details.hidden=!groups.ended.length;
  g.stale.summary.textContent=groups.stale.length+' older issue'+(groups.stale.length===1?'':'s')+' with unfinished fronts';
  g.stale.details.hidden=!groups.stale.length;
  for(const name of ['active','ended','stale'])if(g[name].details.open)populateGroup(name);

  if(focusedKey)restoreIssueFocus(focusedKey,activeElement?.dataset?.focusKey,groups,g);
}
/** Moving or removing a focused card drops the focus: put it back on the same control, else on what now stands for
 *  the card (its closed group, the "Show N more" button), else on the section. */
function restoreIssueFocus(cardKey,controlKey,groups,groupNodes){
  const entry=issueCache.get(cardKey);
  const shown=Boolean(entry)&&document.contains(entry.card);
  if(shown&&entry.card.contains(document.activeElement))return;
  const inGroup=name=>groups[name].some(it=>issueKey(it.issue.workspace,it.issue.id)===cardKey);
  const closed=['active','ended','stale'].find(name=>inGroup(name)&&!groupNodes[name].details.open);
  const control=entry&&entry.focusables.get(controlKey);
  if(closed)groupNodes[closed].summary.focus();
  else if(control&&shown)control.focus();
  else if(inGroup('action')&&!moreButton.hidden)moreButton.focus();
  else document.getElementById('issues').focus();
}
function applyIssues(payload){lastIssues=payload;issuesLoaded=true;renderIssuesSection();renderHeadline()}
function applyInbox(payload){inboxLoaded=true;inboxFailures=(payload.events||[]).filter(e=>e.loud).length;renderInbox(payload);renderHeadline()}
function applyStats(rows){lastStats=rows;renderScoreSummary(rows);if(document.getElementById('scoreboard-dialog').open)drawStats(rows)}

let headlineDrawn=null;
/** Renders the one-sentence headline, only touching the DOM when its text actually changes. Before the first
 *  board snapshot arrives this keeps the static "Waiting for data…" text rather than claiming "No agents
 *  running", which it does not yet know to be true. */
function renderHeadline(){
  const s=lastSnapshot;
  if(!s){
    if(headlineDrawn==='pending')return;
    headlineDrawn='pending';
    document.getElementById('headline').textContent='Waiting for data…';
    return;
  }
  const live=splitAgents(s.agents||[]).live;
  const runningAgents=live.filter(a=>a.state==='running').length;
  const idleAgents=live.length-runningAgents;
  const ciRed=((s.ci&&s.ci.entries)||[]).filter(e=>e.state==='failed').length;
  const quota=(s.quota&&s.quota.lines)||[];
  const parts=headline({runningAgents,idleAgents,issuesLoaded,actionIssues:lastActionCount,pendingDecisions:lastPendingTotal,ciRed,inboxLoaded,inboxFailures,quota});
  const sig=JSON.stringify(parts);
  if(sig===headlineDrawn)return;
  headlineDrawn=sig;
  const host=document.getElementById('headline');host.replaceChildren();
  parts.forEach((p,i)=>{
    if(i>0)host.append(el('span','sep',' · '));
    const cls=p.level==='warn'?'lv-warn':p.level==='err'?'text-err':'';
    if(p.target){
      const a=document.createElement('a');a.href=p.target;if(cls)a.className=cls;a.textContent=p.text;
      a.addEventListener('click',event=>{event.preventDefault();const target=document.querySelector(p.target);if(target){target.scrollIntoView({block:'start'});target.focus()}});
      host.append(a);
    } else host.append(el('span',cls,p.text));
  });
}

function update(s,forceHordeKey){
  if(lastSnapshot){const age=Date.parse(lastSnapshot.at)-Date.parse(s.at);if(age>0&&age<60000)return}
  lastSnapshot=s;
  renderCamp(s);renderAgents(s);renderEndedAgents(s);renderIssuesSection();renderHorde(s,forceHordeKey);renderCi(s);renderQueue(s);
  const runningAgents=(s.agents||[]).filter(a=>a.state==='running').length;
  const failedAgents=splitAgents(s.agents||[]).ended.filter(a=>['fail','died','killed'].includes(runState(a))).length;
  const redCi=((s.ci&&s.ci.entries)||[]).filter(e=>e.state==='failed').length;
  let tightest;
  for(const q of (s.quota&&s.quota.lines)||[]){if(q.off)continue;
    for(const value of [q.five,q.week]){const pct=pctOf(value);if(pct===undefined)continue;if(tightest===undefined||pct>tightest)tightest=pct}
  }
  const tightestLv=tightest===undefined?'unknown':quotaLevel(String(tightest));
  document.getElementById('mascot').dataset.pose=posture({runningAgents,redCi,failedAgents,tightest:tightestLv});
  document.getElementById('updated').textContent='Last updated · '+new Date(s.at).toLocaleTimeString();
  document.getElementById('offline').style.display='none';
  renderHeadline();
}
async function loadBoard(){const r=await fetch('/api/board',{cache:'no-store'});if(!r.ok)throw Error();online=true;update(await r.json())}
async function poll(){try{await loadBoard()}
  catch{online=false;paintStops();document.getElementById('offline').textContent='Offline · the orchestra has gone quiet, reconnecting…';document.getElementById('offline').style.display='inline';document.getElementById('updated').textContent='';document.getElementById('mascot').dataset.pose='offline';document.getElementById('camp').classList.add('offline');setTimeout(poll,3000);return}
  setTimeout(poll,3000)}
let lastStats=[];
async function pollStats(){try{const r=await fetch('/api/stats',{cache:'no-store'});if(r.ok)applyStats(await r.json())}catch{}setTimeout(pollStats,15000)}
async function pollIssues(){try{const r=await fetch('/api/issues',{cache:'no-store'});if(!r.ok)throw Error();applyIssues(await r.json())}catch{issuesLoaded=false;renderHeadline()}setTimeout(pollIssues,15000)}
async function loadInbox(){const r=await fetch('/api/inbox',{cache:'no-store'});if(!r.ok)throw Error();applyInbox(await r.json())}
async function pollInbox(){try{await loadInbox()}catch{inboxLoaded=false;renderHeadline()}setTimeout(pollInbox,5000)}
setInterval(tickAgents,1000);
poll();pollStats();pollIssues();pollInbox();
const cliToggle=document.getElementById('horde-cli-toggle');try{showHordeCli=localStorage.getItem('orq-horde-cli')==='true';cliToggle.checked=showHordeCli}catch{}cliToggle.addEventListener('change',()=>{showHordeCli=cliToggle.checked;try{localStorage.setItem('orq-horde-cli',String(showHordeCli))}catch{}if(lastSnapshot)renderHorde(lastSnapshot)});document.getElementById('gc').disabled=!actionToken;document.getElementById('gc').title=actionToken?'Show safe GC dry-run report':'Open the token URL printed by this orq dash run to enable actions';document.getElementById('gc').addEventListener('click',async()=>{const report=await action('gc');if(report&&report.ok&&confirm('Apply GC and remove the items listed as removable or archivable?'))action('gc',{confirm:true})});
const scoreboardDialog=document.getElementById('scoreboard-dialog');
document.getElementById('full-scoreboard').addEventListener('click',()=>{drawStats(lastStats);scoreboardDialog.showModal()});
document.getElementById('scoreboard-close').addEventListener('click',()=>scoreboardDialog.close());
document.getElementById('tail-close').addEventListener('click',closeTail);document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!document.getElementById('tail-panel').hidden&&!document.querySelector('dialog[open]'))closeTail()});
</script></body></html>`;

type InboxEvent = Pick<Listed, "id" | "at" | "kind" | "state" | "owner" | "issue" | "title" | "status" | "loud" | "answer">;

export interface DashServerOptions {
  getBoard: () => Promise<Snapshot>;
  getStats?: () => Promise<unknown>;
  getIssues?: () => Promise<unknown>;
  getInbox?: () => Promise<{ events: Listed[]; total: number }>;
  workspaces?: string[];
  token?: string;
  readOnly?: boolean;
  /** Test seam for detached CLI launches with stdout and stderr redirected to the supplied file descriptor. */
  spawnAction?: (args: string[], cwd: string | undefined, logFd: number) => ChildProcess;
  /** Test seam for how long a stop request waits for `orq agent stop` before it answers "pending". */
  stopWaitMs?: number;
  /** Test seam for the read-only reviewer selection performed while preparing a re-pick preview. */
  pickReview?: (args: string[], cwd?: string) => { code: number; output: string };
  /** Test seam for the rotation history, written only once a re-picked review has started. */
  recordPick?: typeof recordPick;
  /** Test seam for pane reads; production uses the existing herdr/tmux reader with a short command timeout. */
  readTailPane?: (pane: string) => string | undefined;
}

type TailReply = { state: string; source: "log" | "screen" | "answer"; text: string; notice?: string; truncated: boolean };

/** Removes tail replies outside the short reuse window so quiet units cannot accumulate in a long-lived server. */
export function evictExpiredTailCache<T extends { at: number }>(tails: Map<string, T>, now = Date.now()): void {
  for (const [unit, entry] of tails) if (now - entry.at >= 1000) tails.delete(unit);
}

/** Reads only the final bounded byte window of an artifact. */
function readTailFile(file: string): { text: string; truncated: boolean } | undefined {
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size, length = Math.min(size, TAIL_MAX_BYTES), offset = size - length, buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, offset);
      let text = buffer.toString("utf8");
      if (offset) {
        const previous = Buffer.alloc(1);
        readSync(fd, previous, 0, 1, offset - 1);
        if (previous[0] !== 10) text = text.replace(/^[^\n]*(?:\n|$)/, "");
      }
      return { text, truncated: offset > 0 };
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/** Removes terminal control sequences before returning agent output to a browser. */
function cleanTail(text: string): string {
  return text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][0-2A-Z])/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** Resolves tail data from a unit in the current dashboard snapshot, never from a client supplied path. */
function agentTail(unit: string, board: Snapshot, options: DashServerOptions): TailReply | undefined {
  const found = board.agents.find((item) => item.unit === unit), agent = found && { ...found, state: runState(found) };
  if (!agent || !agent.workspace || !Array.isArray(board.workspaces) || !board.workspaces.includes(agent.workspace)) return undefined;
  const stateFile = join(stateDir(), "agents", `${unit}.json`);
  let run: { prefix?: string; at?: string };
  try { run = JSON.parse(readFileSync(stateFile, "utf8")) as typeof run; } catch { return { state: agent.state, source: "log", text: "", notice: "Run details are unavailable", truncated: false }; }
  const prefix = typeof run.prefix === "string" ? run.prefix : "";
  if (!prefix) return { state: agent.state, source: "log", text: "", notice: "Run prefix is unavailable", truncated: false };
  let job: { unit?: string; format?: string; tui?: boolean } = {};
  try { job = JSON.parse(readFileSync(`${prefix}.job.json`, "utf8")) as typeof job; } catch { /* the state record can outlive its job */ }
  if (job.unit && job.unit !== unit) return { state: agent.state, source: "log", text: "", notice: "This run's prefix belongs to another unit; output is unavailable", truncated: false };
  try {
    for (const file of readdirSync(join(stateDir(), "agents"))) {
      if (!file.endsWith(".json") || file === `${unit}.json`) continue;
      try {
        const other = JSON.parse(readFileSync(join(stateDir(), "agents", file), "utf8")) as { prefix?: string; at?: string };
        if (other.prefix === prefix && Date.parse(other.at ?? "") > Date.parse(run.at ?? ""))
          return { state: agent.state, source: "log", text: "", notice: "This run's prefix has been reused; output is unavailable", truncated: false };
      } catch { /* ignore torn unrelated state records */ }
    }
  } catch { /* no state directory listing */ }
  let result: TailReply;
  if (agent.state !== "running" && agent.state !== "idle") {
    const answer = readTailFile(`${prefix}.out.md`);
    result = answer?.text.trim() ? { state: agent.state, source: "answer", text: answer.text, truncated: answer.truncated }
      : tailFromLog(prefix, agent.state, job.format);
  } else if (job.tui) {
    let pane = "";
    try { pane = readFileSync(`${prefix}.pane`, "utf8").trim(); } catch { /* launch may not have recorded its screen yet */ }
    const reader = options.readTailPane ?? ((id: string) => readPane(id, 80, (command, args) => spawnSync(command, args, { encoding: "utf8", timeout: 750 })));
    const screen = pane ? reader(pane) : undefined;
    result = screen === undefined ? { state: agent.state, source: "screen", text: "", notice: "Screen is closed or unavailable", truncated: false }
      : { state: agent.state, source: "screen", text: screen, truncated: false };
  } else result = tailFromLog(prefix, agent.state, job.format);
  const safe = String(scrub(cleanTail(result.text))), rendered = safe.slice(-TAIL_RENDER_MAX);
  return { ...result, text: rendered, truncated: result.truncated || rendered.length < safe.length };
}

function tailFromLog(prefix: string, state: string, format: string | undefined): TailReply {
  const data = readTailFile(`${prefix}.log`);
  if (!data) return { state, source: "log", text: "", notice: "Log file is missing or unavailable", truncated: false };
  const show = (FORMATS[format ?? "text"] ?? FORMATS.text).show;
  const lines = data.text.split(/\r?\n/).filter(Boolean).map((line) => { try { return show(line); } catch { return undefined; } }).filter((line): line is string => typeof line === "string");
  const text = lines.join("");
  return { state, source: "log", text, notice: text ? undefined : "No displayable output in the log window", truncated: data.truncated };
}

type DashAction = { action: string; [key: string]: unknown };

/** Runs the existing CLI entry point with an argv array, preserving command validation without invoking a shell. */
function runCli(args: string[], cwd?: string): { code: number; output: string } {
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 });
  return { code: result.status ?? 1, output: [result.stdout, result.stderr].filter(Boolean).join("").trim() || (result.error?.message ?? "Command failed") };
}

type RunJob = { cmd?: string; repo?: string; dir?: string; wt?: string; base?: string; agent?: string; model?: string; effort?: string;
  account?: string; session?: string; prefix?: string; prompt?: string; role?: string; ro?: boolean; argv?: string[] };
type FrontTarget = { issue: { id: string; workspace: string }; front: { worktree: string }; dir: string; files: string[] };

function readJob(file: string): RunJob | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as RunJob; } catch { return undefined; }
}

/** Resolves only IDs already present in the current issue snapshot; all artifact paths are derived on the server. */
function artifactTarget(action: DashAction, issues: unknown): FrontTarget | string {
  if (typeof action.id !== "string" || typeof action.workspace !== "string" || typeof action.front !== "string") return "Workspace, issue, and front identifiers are required";
  const list = Array.isArray(issues) ? issues : (issues as { issues?: unknown[] } | undefined)?.issues ?? [];
  const matches = list.filter((x): x is { id: string; workspace: string; fronts?: { worktree: string }[] } =>
    Boolean(x && typeof x === "object" && (x as { id?: unknown }).id === action.id && (x as { workspace?: unknown }).workspace === action.workspace));
  if (matches.length !== 1) return "Unknown issue";
  const issue = matches[0];
  const front = issue.fronts?.find((x) => x?.worktree === action.front);
  if (!front) return "Unknown front";
  const dir = join(issue.workspace, ".orquestra", issue.id);
  let files: string[];
  try { files = readdirSync(dir); } catch { return "Issue artifacts are unavailable"; }
  return { issue, front, dir, files };
}

/** Reads recorded runs belonging to the selected worktree, ignoring malformed or unrelated artifacts. */
function jobs(target: FrontTarget): { name: string; job: RunJob }[] {
  return target.files.filter((f) => f.endsWith(".job.json")).flatMap((name) => {
    const job = readJob(join(target.dir, name));
    return job && (job.repo === target.front.worktree || job.dir === target.front.worktree || job.wt === target.front.worktree)
      ? [{ name: name.slice(0, -".job.json".length), job }] : [];
  });
}

/** Orders a run by its completion record, falling back to its job metadata timestamp. */
function runTime(target: FrontTarget, name: string): number {
  for (const suffix of [".done", ".job.json"]) try { return statSync(join(target.dir, `${name}${suffix}`)).mtimeMs; } catch { /* try the job metadata */ }
  return 0;
}

const readText = (file: string): string => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };

/** Repo name inside the workspace and default branch of a worktree, read from its git files (no git process per poll). */
function gitFront(workspace: string, worktree: string): { repo?: string; base?: string } {
  const marker = /^gitdir: (.+)$/.exec(readText(join(worktree, ".git")))?.[1];
  const gitDir = marker ? resolve(worktree, marker).replace(/[\\/]worktrees[\\/][^\\/]+$/, "") : join(worktree, ".git");
  const repo = relative(workspace, dirname(gitDir));
  const base = /^ref: refs\/remotes\/origin\/(.+)$/.exec(readText(join(gitDir, "refs", "remotes", "origin", "HEAD")))?.[1];
  return { ...(repo && !repo.startsWith("..") && !isAbsolute(repo) ? { repo } : {}), ...(base ? { base } : {}) };
}

type FrontWork = { name: string; repo?: string; base?: string; impl?: { name: string; job: RunJob }; session?: string;
  review?: { name: string; job: RunJob }; reviewPrompt?: string; unavailable: { verify: string; repick: string; resume: string } };

/** Collects what each work action needs from the front's recorded runs, and why an action is unavailable. */
function frontWork(target: FrontTarget): FrontWork {
  const newest = (match: (name: string, job: RunJob) => boolean) => jobs(target).filter(({ name, job }) => match(name, job))
    .sort((a, b) => runTime(target, b.name) - runTime(target, a.name))[0];
  const impl = newest((name, job) => /^impl-/.test(name) && !job.ro);
  const verify = newest((_name, job) => job.cmd === "verify");
  const review = newest((name, job) => /^review2?-/.test(name) && Boolean(job.ro));
  const fromGit = gitFront(target.issue.workspace, target.front.worktree);
  const name = impl?.name.replace(/^impl-/, "") ?? (basename(target.front.worktree).replace(/[^A-Za-z0-9._-]/g, "-") || "front");
  const repo = verify?.job.repo ?? fromGit.repo, base = verify?.job.base ?? fromGit.base;
  // The first run of some agents records its session only in <prefix>.id.
  const session = impl ? readText(join(target.dir, `${impl.name}.id`)) || impl.job.session : undefined;
  // Never <review>.prompt.md: it embeds the diff of the round it was written for. A second reviewer shares review-<front>.md.
  const prompt = review && [`${review.name}.md`, `${review.name.replace(/^review2-/, "review-")}.md`, `review-${name}.md`].find((f) => target.files.includes(f));
  const live = verify && alive(Number(readText(join(target.dir, `${verify.name}.pid`))));
  return { name, repo, base, impl, session, review, ...(prompt ? { reviewPrompt: join(target.dir, prompt) } : {}), unavailable: {
    verify: live ? "Tests are already running for this front" : !repo ? "Could not tell the repo of this front" : !base ? "Could not tell the base branch of this front" : "",
    repick: !prompt ? "No previous review prompt is available for this front" : !impl?.job.agent ? "Front implementer is missing from its recorded job" : !base ? "Could not tell the base branch of this front" : "",
    resume: impl?.job.agent && session ? "" : "Front has no resumable implementer session",
  } };
}

/** Highest N among the issue's fix-<N>.md prompts, which is what orq rounds counts. */
const lastFix = (files: string[]): number => Math.max(0, ...files.map((f) => Number(/^fix-(\d+)\.md$/.exec(f)?.[1] ?? 0)));

/** Formats argv for the confirmation view without changing the argv used to launch the CLI. */
function commandText(args: string[]): string { return `orq ${args.map((x, i) => i === 0 || /^--?[a-zA-Z][\w-]*$/.test(x) ? x : JSON.stringify(x)).join(" ")}`; }

/** Starts the CLI in a separate process group with output directed to its launch log. */
function spawnCli(args: string[], cwd: string | undefined, logFd: number): ChildProcess {
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  return spawn(process.execPath, [cli, ...args], { cwd, detached: true, stdio: ["ignore", logFd, logFd] });
}

/** Identifies new or replaced artifacts even when a resume reuses an existing prefix. */
function artifactStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch { return undefined; }
}

/** Reads the last complete lines in the launch log, within the startup output limit. */
function launchLog(logPath: string): string {
  try {
    const fd = openSync(logPath, "r");
    try {
      const { size } = fstatSync(fd);
      const offset = Math.max(0, size - STARTUP_OUTPUT_BYTES);
      const buffer = Buffer.alloc(size - offset);
      const length = readSync(fd, buffer, 0, buffer.length, offset);
      const tail = buffer.toString("utf8", 0, length);
      return (offset ? tail.replace(/^[^\n]*(?:\n|$)/, "") : tail).trim();
    } finally { closeSync(fd); }
  } catch { return ""; }
}

type StartupResult = { ok: true; output: string } | { ok: true; pid: number; started: "artifact" | "timeout" } | { ok: false; error: string };

/** Reports launcher refusals until the new job appears or the wait elapses. `onEnd` runs when the command ends, even after that. */
function startAction(preview: WorkPreview, logPath: string, spawner: NonNullable<DashServerOptions["spawnAction"]>,
  waitMs = STARTUP_WAIT_MS, onEnd?: () => void): Promise<StartupResult> {
  const artifacts = preview.prefix ? [".job.json", ".pid"].map((suffix) => preview.prefix + suffix) : [];
  const before = artifacts.map(artifactStamp);
  const hasNewArtifact = () => artifacts.some((path, i) => {
    const stamp = artifactStamp(path);
    return stamp !== undefined && stamp !== before[i];
  });
  const fd = openSync(logPath, "ax", 0o600);
  let child: ChildProcess;
  try { child = spawner(preview.args, preview.cwd, fd); }
  finally { closeSync(fd); }
  child.unref();
  return new Promise((resolveStart) => {
    function finish(result: StartupResult) {
      clearInterval(check);
      clearTimeout(deadline);
      child.removeListener("exit", exited);
      resolveStart(result);
    }
    function exited(code: number | null, signal: NodeJS.Signals | null) {
      const output = String(scrub(launchLog(logPath)));
      if (code === 0) finish({ ok: true, output });
      else finish({ ok: false, error: output || (signal ? `Command exited with signal ${signal}` : `Command exited with code ${code}`) });
    }
    const check = setInterval(() => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (hasNewArtifact()) finish({ ok: true, pid: child.pid, started: "artifact" });
    }, 50);
    const deadline = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode, child.signalCode);
      else if (child.pid) finish({ ok: true, pid: child.pid, started: hasNewArtifact() ? "artifact" : "timeout" });
      else finish({ ok: false, error: "Could not start action" });
    }, waitMs);
    child.once("exit", exited);
    if (onEnd) { child.once("exit", onEnd); child.once("error", onEnd); }
    child.once("error", (error) => finish({ ok: false, error: String(scrub(error.message.trim())) }));
  });
}

/** Adds server-derived unavailable reasons so the page can disable work buttons with a useful tooltip. */
function withWorkAvailability(issues: unknown): unknown {
  const list = Array.isArray(issues) ? issues : (issues as { issues?: unknown[] } | undefined)?.issues;
  if (!Array.isArray(list)) return issues;
  const annotated = list.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const issue = entry as { id: string; workspace: string; fronts?: { worktree: string; [key: string]: unknown }[] };
    const fronts = (issue.fronts ?? []).map((front) => {
      const target = artifactTarget({ action: "verify", id: issue.id, workspace: issue.workspace, front: front.worktree }, issues);
      if (typeof target === "string") return { ...front, actionUnavailable: { verify: target, repick: target, resume: target } };
      return { ...front, actionUnavailable: frontWork(target).unavailable };
    });
    return { ...issue, fronts };
  });
  return Array.isArray(issues) ? annotated : { ...(issues as object), issues: annotated };
}

type WorkReply = { status: number; body: Record<string, unknown> };
type WorkPreview = { args: string[]; cwd?: string; command: string; prefix?: string; pick?: string; followupPath?: string; at: number };

function savePreview(previews: Map<string, WorkPreview>, key: string, preview: Omit<WorkPreview, "at">): void {
  for (const [oldKey, old] of previews) if (Date.now() - old.at > PREVIEW_TTL_MS) previews.delete(oldKey);
  while (previews.size >= 32) previews.delete(previews.keys().next().value!);
  previews.set(key, { ...preview, at: Date.now() });
}

/** Consumes a preview: each confirmation needs its own. */
function takePreview(previews: Map<string, WorkPreview>, key: string): WorkPreview | undefined {
  const preview = previews.get(key);
  previews.delete(key);
  return preview && Date.now() - preview.at <= PREVIEW_TTL_MS ? preview : undefined;
}
const NO_PREVIEW = { status: 400, body: { ok: false, error: "No valid preview for this target; preview the action again" } };

type StopReport = { outcome: string; message: string; dirty: boolean };

/** Finds the JSON line of `orq agent stop --json` in its output, which can also hold warnings. */
function stopReport(output: string): StopReport | undefined {
  for (const line of output.split(/\r?\n/).reverse()) {
    try {
      const value = JSON.parse(line) as Partial<StopReport> | null;
      if (value && ["stopped", "pending", "ended", "dead", "starting", "unknown"].includes(value.outcome ?? "") && typeof value.message === "string")
        return { outcome: value.outcome!, message: String(scrub(value.message)), dirty: value.dirty === true };
    } catch { /* not the JSON line */ }
  }
  return undefined;
}

/** Previews or runs `orq agent stop` for a live agent of the current board snapshot. A unit stays in `stopping` until
 *  its command ends, even when the request has already answered "pending". */
async function stopAction(action: DashAction, options: DashServerOptions, previews: Map<string, WorkPreview>, stopping: Set<string>): Promise<WorkReply> {
  const refuse = (error: string, status = 400): WorkReply => ({ status, body: { ok: false, error } });
  const { unit } = action;
  if (typeof unit !== "string" || !unit) return refuse("Agent unit is required");
  const board = await options.getBoard();
  const agent = board.agents.find((item) => item.unit === unit);
  if (!agent) return refuse("Unknown agent");
  if (!agent.workspace || !Array.isArray(board.workspaces) || !board.workspaces.includes(agent.workspace)) return refuse("Agent belongs to a workspace outside this dash");
  if (agent.state !== "running" && agent.state !== "idle") return refuse(`This agent has already ended (${runState(agent)})`);
  if (stopping.has(unit)) return refuse("This agent is already being stopped", 409);
  const key = JSON.stringify([action.action, unit]);
  if (action.preview === true) {
    const args = ["agent", "stop", unit, "--json"], command = commandText(args);
    savePreview(previews, key, { args, cwd: agent.workspace, command });
    return { status: 200, body: { ok: true, command } };
  }
  const preview = takePreview(previews, key);
  if (!preview) return NO_PREVIEW;
  const { command } = preview;
  let dir: string | undefined, output = "";
  const release = () => {
    stopping.delete(unit);
    try { if (dir) rmSync(dir, { recursive: true, force: true }); } catch { /* a temporary file left behind is harmless */ }
  };
  stopping.add(unit);
  let result: StartupResult;
  try {
    dir = mkdtempSync(join(tmpdir(), "orq-dash-stop-"));
    const logPath = join(dir, "stop.log");
    result = await startAction(preview, logPath, options.spawnAction ?? spawnCli, options.stopWaitMs ?? STOP_WAIT_MS, () => { output = launchLog(logPath); release(); });
  } catch (error) {
    release();
    return { status: 400, body: { ok: false, command, error: error instanceof Error ? scrub(error.message.trim()) : "Could not start action" } };
  }
  if (result.ok && "started" in result)
    return { status: 200, body: { ok: true, command, outcome: "pending", message: "The agent has not stopped yet; the stop command is still running" } };
  const report = stopReport(output);
  if (!report) {
    const detail = String(scrub(output)) || (result.ok ? "" : result.error);
    return { status: 409, body: { ok: false, command, error: `orq agent stop gave no readable result${detail ? `: ${detail}` : ""}` } };
  }
  const ok = report.outcome === "stopped" || report.outcome === "pending";
  return { status: ok ? 200 : 409, body: { ok, command, ...report, ...(ok ? {} : { error: report.message }) } };
}

/** Builds and optionally starts one work action using the current snapshot and the front's recorded run metadata. */
async function workAction(action: DashAction, options: DashServerOptions, previews: Map<string, WorkPreview>, stopping: Set<string>): Promise<WorkReply> {
  const only = (...keys: string[]) => Object.keys(action).every((key) => ["action", "preview", "confirm"].includes(key) || keys.includes(key));
  if (!WORK_ACTIONS.includes(action.action)) return { status: 400, body: { ok: false, error: "Unknown action" } };
  if (action.preview !== true && action.confirm !== true) return { status: 400, body: { ok: false, error: "Preview or confirmation required" } };
  const keys = action.action === "agent.stop" ? ["unit"] : action.action === "agent.resume" ? ["id", "workspace", "front", "reason", "prompt"] : ["id", "workspace", "front"];
  if (!only(...keys)) return { status: 400, body: { ok: false, error: "Unexpected action argument" } };
  if (action.action === "agent.stop") return stopAction(action, options, previews, stopping);
  if (action.action === "agent.resume" && (!(["review", "verify", "unblock", "external"] as unknown[]).includes(action.reason) || typeof action.prompt !== "string"))
    return { status: 400, body: { ok: false, error: "Resume needs a valid reason and follow-up prompt" } };
  if (action.action === "agent.resume") {
    const text = action.prompt as string;
    if (!text.trim()) return { status: 400, body: { ok: false, error: "Follow-up prompt cannot be empty" } };
    if (Buffer.byteLength(text, "utf8") > FOLLOWUP_MAX_BYTES) return { status: 400, body: { ok: false, error: `Follow-up prompt exceeds ${FOLLOWUP_MAX_BYTES} bytes` } };
  }
  const issues = options.getIssues ? await options.getIssues() : [];
  const target = artifactTarget(action, issues);
  if (typeof target === "string") return { status: 400, body: { ok: false, error: target } };
  const id = target.issue.id, wt = target.front.worktree;
  const promptHash = createHash("sha256").update(typeof action.prompt === "string" ? action.prompt : "").digest("hex");
  const key = JSON.stringify([action.action, target.issue.workspace, id, wt, action.reason ?? "", promptHash]);
  if (action.preview === true) {
    const work = frontWork(target), cwd = target.issue.workspace;
    const reason = work.unavailable[action.action === "verify" ? "verify" : action.action === "review.repick" ? "repick" : "resume"];
    if (reason) return { status: 400, body: { ok: false, error: reason } };
    const impl = work.impl?.job;
    let args: string[], command: string | undefined, prefix: string, pick: string | undefined, followupPath: string | undefined;
    if (action.action === "verify") {
      prefix = join(target.dir, `verify-${work.name}`);
      args = ["verify", "-w", cwd, "-r", work.repo!, "-d", wt, "-b", work.base!, "-o", prefix];
    } else if (action.action === "review.repick") {
      const last = work.review?.job.agent;
      const pickArgs = ["pick", "review", "--impl-agent", impl!.agent!, ...(last ? ["--exclude-agent", last] : []), "-w", cwd, "-d", wt, "--base", work.base!, "--no-record"];
      const picked = options.pickReview ? options.pickReview(pickArgs, cwd) : runCli(pickArgs, cwd);
      if (picked.code !== 0) return { status: 400, body: { ok: false, error: picked.output || "No eligible reviewer" } };
      pick = picked.output.split(/\r?\n/).find((line) => line.startsWith("-a "))?.trim();
      if (!pick) return { status: 400, body: { ok: false, error: "No eligible reviewer was selected" } };
      let n = Math.max(1, lastFix(target.files));
      while (target.files.some((f) => f.startsWith(`review-${work.name}-${n}.`))) n++;
      prefix = join(target.dir, `review-${work.name}-${n}`);
      const context = [`${work.impl!.name}.md`, `${work.impl!.name}.out.md`].filter((f) => target.files.includes(f)).flatMap((f) => ["-i", join(target.dir, f)]);
      args = ["agent", ...pick.split(/\s+/), "-t", `${id} review ${work.name}`, "-d", wt, "-o", prefix, "-b", work.base!, "-r", "--role", "review", ...context, "--", work.reviewPrompt!];
      command = `${commandText(pickArgs)} && ${commandText(args)}`;
    } else {
      const n = lastFix(target.files) + 1;
      followupPath = join(target.dir, `fix-${n}.md`);
      prefix = join(target.dir, work.impl!.name);
      args = ["agent", "-a", impl!.agent!, "-t", `${id} fix${n} ${work.name}`, "-d", wt, "-o", prefix, "-R", work.session!, "--reason", action.reason as string,
        ...(impl!.model ? ["-m", impl!.model] : []), ...(impl!.effort ? ["-e", impl!.effort] : []), ...(impl!.account ? ["-c", impl!.account] : []), "--", followupPath];
    }
    command ??= commandText(args);
    savePreview(previews, key, { args, cwd, command, prefix, pick, followupPath });
    return { status: 200, body: { ok: true, command, ...(followupPath ? { followupFile: basename(followupPath) } : {}) } };
  }
  const preview = takePreview(previews, key);
  if (!preview) return NO_PREVIEW;
  const { followupPath } = preview;
  if (action.action === "agent.resume") {
    if (!followupPath) return { status: 400, body: { ok: false, error: "Resume preview has no prompt target" } };
    try { writeFileSync(followupPath, action.prompt as string, { flag: "wx" }); }
    catch { return { status: 400, body: { ok: false, error: "Could not save the follow-up prompt" } }; }
  }
  // The recorded pick is how the issues view knows which reviewer answered.
  const pickPath = preview.pick ? `${preview.prefix}.pick` : undefined;
  if (pickPath) {
    try { writeFileSync(pickPath, `${preview.pick}\n`, { flag: "wx" }); }
    catch { return { status: 400, body: { ok: false, error: "This review round was already started; preview the action again" } }; }
  }
  // A refused launch must not leave files that orq rounds would count as a round.
  const discard = () => { for (const f of [followupPath, pickPath]) if (f) rmSync(f, { force: true }); };
  let result: StartupResult;
  try {
    const logPath = join(target.dir, `${basename(preview.prefix!)}.dash-${randomBytes(8).toString("hex")}.log`);
    result = await startAction(preview, logPath, options.spawnAction ?? spawnCli);
  } catch (error) {
    discard();
    return { status: 400, body: { ok: false, command: preview.command, error: error instanceof Error ? scrub(error.message.trim()) : "Could not start action" } };
  }
  if (!result.ok) discard();
  else if (preview.pick) {
    const flag = (name: string) => new RegExp(`(?:^|\\s)${name}\\s+(\\S+)`).exec(preview.pick!)?.[1] ?? "";
    try { (options.recordPick ?? recordPick)("review", flag("--level") || "medium", flag("-a"), flag("-m")); }
    catch { /* the review is running; only the rotation history misses it */ }
  }
  return { status: result.ok ? 200 : 409, body: { ...result, command: preview.command } };
}

/** Validates a browser action against the current dashboard data before calling the corresponding CLI command. */
async function performAction(action: DashAction, options: DashServerOptions): Promise<{ ok: boolean; output: string }> {
  const board = await options.getBoard();
  const roster = board.roster ?? [];
  const only = (...keys: string[]) => Object.keys(action).every((key) => key === "action" || keys.includes(key));
  if (action.action === "agent.on" || action.action === "agent.off") {
    if (!only("agent", "account")) return { ok: false, output: "Unexpected agent action argument" };
    if (typeof action.agent !== "string" || (action.account !== undefined && typeof action.account !== "string")) return { ok: false, output: "Invalid agent target" };
    const row = roster.find((e) => e.agent === action.agent && (e.account ?? undefined) === action.account);
    if (!row) return { ok: false, output: "Unknown agent or account" };
    const args = ["agent", action.action === "agent.on" ? "on" : "off", action.agent];
    if (action.account) args.push(action.account);
    const result = runCli(args);
    return { ok: result.code === 0, output: result.output };
  }
  if (action.action === "block" || action.action === "unblock") {
    if (action.action === "unblock" ? !only("name") : !only("name", "days", "quota", "reason", "until")) return { ok: false, output: "Unexpected block action argument" };
    if (typeof action.name !== "string" || !roster.some((e) => e.name === action.name)) return { ok: false, output: "Unknown agent or account" };
    if (action.action === "unblock") {
      const result = runCli(["block", "-r", action.name]);
      return { ok: result.code === 0, output: result.output };
    }
    const args = ["block", action.name];
    if (action.until !== undefined) {
      if (action.days !== undefined || action.quota !== undefined) return { ok: false, output: "--until cannot be combined with --days or --quota" };
      const until = dashUntilArg(action.until);
      if (until.error) return { ok: false, output: until.error };
      args.push("--until", until.value!);
    } else if (action.quota === true && action.days === undefined) args.push("--quota");
    else if (action.days === 1 && action.quota !== true) args.push("--days", "1");
    else return { ok: false, output: "Choose one block expiry: one day, quota reset, or a valid --until timestamp" };
    if (action.reason !== undefined) {
      if (typeof action.reason !== "string" || action.reason.length > 500) return { ok: false, output: "Invalid reason" };
      args.push("--reason", action.reason);
    }
    const result = runCli(args);
    return { ok: result.code === 0, output: result.output };
  }
  if (action.action === "claim.release") {
    if (!only("id", "workspace")) return { ok: false, output: "Unexpected claim action argument" };
    if (typeof action.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(action.id)) return { ok: false, output: "Invalid issue ID" };
    if (action.workspace !== undefined && typeof action.workspace !== "string") return { ok: false, output: "Invalid workspace" };
    const payload = options.getIssues ? await options.getIssues() : [];
    const issues = Array.isArray(payload) ? payload : (payload as { issues?: { id: string; workspace: string }[] })?.issues ?? [];
    const matches = issues.filter((issue) => issue?.id === action.id && typeof issue.workspace === "string" &&
      (action.workspace === undefined || issue.workspace === action.workspace));
    if (!matches.length) return { ok: false, output: "Unknown issue ID or workspace" };
    if (matches.length > 1) return { ok: false, output: "Specify the issue's workspace" };
    const result = runCli(["claim", "-w", matches[0].workspace, "-r", action.id, "--any"]);
    return { ok: result.code === 0, output: result.output };
  }
  if (action.action === "gc") {
    if (!only("confirm")) return { ok: false, output: "Unexpected GC action argument" };
    if (action.confirm !== undefined && action.confirm !== true) return { ok: false, output: "GC confirmation required" };
    const args = ["gc"];
    if (action.confirm === true) args.push("--yes");
    const targets = options.workspaces?.length ? options.workspaces : [process.cwd()];
    const outputs = targets.map((ws) => runCli([...args, "-w", ws]));
    return { ok: outputs.every((r) => r.code === 0), output: outputs.map((r) => r.output).filter(Boolean).join("\n\n") };
  }
  return { ok: false, output: "Unknown action" };
}

function jsonReply(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(value));
}

/** Reads a capped JSON request body. */
async function actionBody(req: IncomingMessage): Promise<{ value?: DashAction; status?: number }> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return { status: 403 };
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Keep the socket open on an early return so the client can receive the 413.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > ACTION_MAX_BYTES) return { status: 413 };
      chunks.push(buffer);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as DashAction).action !== "string") return { status: 400 };
    return { value: value as DashAction };
  } catch { return { status: 400 }; }
}

function validToken(candidate: string | undefined, token: string): boolean {
  const received = Buffer.from(candidate ?? "", "utf8"), expected = Buffer.from(token, "utf8");
  const equal = received.length === expected.length ? timingSafeEqual(received, expected) : timingSafeEqual(Buffer.alloc(expected.length), expected);
  return Boolean(candidate) && equal;
}

function loopbackHost(req: IncomingMessage): boolean {
  const header = req.headers.host;
  if (!header) return false;
  try {
    const url = new URL(`http://${header}`), hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = Number(req.socket.localPort);
    return ["localhost", "127.0.0.1", "::1"].includes(hostname) && Number(url.port || 80) === port;
  } catch { return false; }
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => k === "tokens" || !/(?:password|secret|api[_-]?key|token)/i.test(k)).map(([k, v]) => [k, scrub(v)]));
  if (typeof value === "string") return value.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]").replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]").replace(/(--(?:api-?)?key|--token|--password|--secret)\s+[^\s]+/gi, "$1 [redacted]");
  return value;
}

/** Gives the event of a run the user stopped its own quiet status. The event records the reason only in its line,
 *  between the title and the answer's path, which are free text. */
function inboxOutcome(event: Listed): Listed {
  const fields = event.line.slice(event.line.indexOf(event.title) + event.title.length).split(" answer: ")[0];
  const status = event.kind === "done" ? runState({ state: event.status, reason: field(fields, "reason") }) : event.status;
  return status === event.status ? event : { ...event, status, loud: false };
}

/** Creates the dashboard handler with token and same-origin authorization for its small action API. */
export function createDashHandler(options: DashServerOptions) {
  let statsAt = 0, statsValue: unknown, issuesAt = 0, issuesValue: unknown;
  let inboxAt = 0, inboxSig = "", inboxValue: { events: InboxEvent[]; total: number } | undefined;
  let conductorNames = new Map<string, string>();
  const workPreviews = new Map<string, WorkPreview>();
  const stopping = new Set<string>();
  const tails = new Map<string, { at: number; value: TailReply }>();
  const tailsInFlight = new Map<string, Promise<TailReply | undefined>>();
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!loopbackHost(req)) { res.writeHead(403); res.end("Forbidden"); return; }
    const path = new URL(req.url ?? "/", `http://localhost:${req.socket.localPort}`).pathname;
    if (path === "/api/action") {
      if (req.method !== "POST") { res.writeHead(405, { Allow: options.readOnly ? "GET" : "POST" }); res.end("Method Not Allowed"); return; }
      if (options.readOnly || !options.token) { res.writeHead(405, { Allow: "GET" }); res.end("Method Not Allowed"); return; }
      const expectedOrigin = `http://${req.headers.host}`;
      const tokenHeader = req.headers["x-orq-token"];
      if (!validToken(typeof tokenHeader === "string" ? tokenHeader : undefined, options.token) || !req.headers.origin || req.headers.origin !== expectedOrigin ||
          (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin")) {
        jsonReply(res, 403, { error: "Action not authorized" }); return;
      }
      const body = await actionBody(req);
      if (body.status === 413) {
        res.setHeader("Connection", "close");
        res.once("finish", () => req.destroy());
        jsonReply(res, 413, { error: "Action body too large" });
        return;
      }
      if (body.status) { jsonReply(res, body.status, { error: body.status === 400 ? "Invalid JSON action" : "JSON required" }); return; }
      try {
        if (WORK_ACTIONS.includes(body.value!.action)) {
          const result = await workAction(body.value!, options, workPreviews, stopping);
          if (result.body.ok === true && body.value!.confirm === true) { issuesValue = undefined; issuesAt = 0; statsValue = undefined; statsAt = 0; }
          jsonReply(res, result.status, result.body);
          return;
        }
        const result = await performAction(body.value!, options);
        if (result.ok) { issuesValue = undefined; issuesAt = 0; statsValue = undefined; statsAt = 0; }
        jsonReply(res, result.ok ? 200 : 400, result.ok ? { ok: true, output: result.output } : { ok: false, output: result.output });
      } catch { jsonReply(res, 400, { ok: false, output: "Action failed" }); }
      return;
    }
    if (req.method !== "GET") { res.writeHead(405, { Allow: "GET" }); res.end("Method Not Allowed"); return; }
    if (path === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; font-src data:; connect-src 'self'; frame-ancestors 'none'", "X-Frame-Options": "DENY" }); res.end(options.readOnly ? DASH_HTML.replace('data-actions="enabled"', 'data-actions="disabled"') : DASH_HTML); return; }
    const tailRoute = /^\/api\/agents\/([^/]+)\/tail$/.exec(path);
    if (tailRoute) {
      evictExpiredTailCache(tails);
      if (req.headers["sec-fetch-site"] !== undefined && !["same-origin", "none"].includes(req.headers["sec-fetch-site"] as string)) {
        jsonReply(res, 403, { notice: "Tail request is not same-origin" }); return;
      }
      let unit = "";
      try { unit = decodeURIComponent(tailRoute[1]); } catch { /* malformed escape */ }
      if (!unit) { res.writeHead(404); res.end("Not Found"); return; }
      try {
        const board = await options.getBoard();
        const current = board.agents.find((agent) => agent.unit === unit);
        if (!current?.workspace || !Array.isArray(board.workspaces) || !board.workspaces.includes(current.workspace)) { res.writeHead(404); res.end("Not Found"); return; }
        const cached = tails.get(unit);
        if (cached && Date.now() - cached.at < 1000) { jsonReply(res, 200, cached.value); return; }
        let pending = tailsInFlight.get(unit);
        if (!pending) {
          pending = Promise.resolve(agentTail(unit, board, options)).finally(() => tailsInFlight.delete(unit));
          tailsInFlight.set(unit, pending);
        }
        const value = await pending;
        if (!value) { res.writeHead(404); res.end("Not Found"); return; }
        tails.set(unit, { at: Date.now(), value });
        jsonReply(res, 200, value);
      } catch { jsonReply(res, 200, { state: "unknown", source: "log", text: "", notice: "Agent output is unavailable", truncated: false }); }
      return;
    }
    const answerRoute = /^\/api\/issues\/([^/]+)\/answer$/.exec(path);
    if (answerRoute) {
      const query = new URL(req.url ?? "/", `http://localhost:${req.socket.localPort}`);
      let id = "";
      try { id = decodeURIComponent(answerRoute[1]); } catch { /* malformed escape */ }
      const file = query.searchParams.get("file") ?? "";
      const answer = answerFile(options.workspaces ?? [], id, file);
      if (!answer) { res.writeHead(404); res.end("Not Found"); return; }
      try {
        const fd = await import("node:fs/promises").then((fs) => fs.open(answer, "r"));
        try {
          const info = await fd.stat(), size = Math.min(info.size, ANSWER_MAX_BYTES), buffer = Buffer.alloc(size);
          await fd.read(buffer, 0, size, 0);
          const truncated = info.size > size;
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
          res.end(String(scrub(buffer.toString("utf8"))) + (truncated ? "\n\n[truncated at 256 KiB]" : ""));
        } finally { await fd.close(); }
      } catch { res.writeHead(404); res.end("Not Found"); }
      return;
    }
    if (path !== "/api/board" && path !== "/api/stats" && path !== "/api/issues" && path !== "/api/inbox") { res.writeHead(404); res.end("Not Found"); return; }
    try {
      let data: unknown;
      if (path === "/api/board") {
        // Board data is fetched for every request; keep the post-action refresh independent of any older poll.
        const board = await options.getBoard();
        conductorNames = new Map((board.conductors ?? []).map((conductor) => [conductor.id, conductor.name]));
        // Lets a reloaded page, or a second one, show the stops still running.
        data = stopping.size ? { ...board, stopping: [...stopping] } : board;
      }
      else if (path === "/api/issues") {
        if (!issuesValue || Date.now() - issuesAt > 3000) { issuesValue = options.getIssues ? await options.getIssues() : []; issuesAt = Date.now(); }
        data = withWorkAvailability(issuesValue);
      } else if (path === "/api/inbox") {
        const workspaces = options.workspaces ?? [], sig = `${inboxSignature()}|${workspaces.join(",")}`;
        if (!inboxValue || inboxSig !== sig || Date.now() - inboxAt >= 15_000) {
          const all = options.getInbox ? await options.getInbox() : undefined;
          const source = all?.events ?? listUnacked(workspaces);
          const events = source.map(inboxOutcome).sort((a, b) => Number(b.loud) - Number(a.loud) || b.at - a.at).slice(0, 100)
            .map(({ id, at, kind, state, owner, issue, title, status, loud, answer }) => {
              const file = answer && basename(answer);
              return { id, at, kind, state, owner, issue, title, status, loud,
                answer: file && issue && answerFile(workspaces, issue, file) ? file : undefined };
            });
          inboxValue = { events, total: all?.total ?? source.length }; inboxAt = Date.now(); inboxSig = sig;
        }
        const now = Date.now();
        data = { events: inboxValue.events.map(({ at, ...event }) => ({
          ...event, owner: conductorNames.get(event.owner) || event.owner, age: Math.max(0, Math.floor((now - at) / 1000)),
        })), total: inboxValue.total };
      } else {
        if (!statsValue || Date.now() - statsAt > 5000) { statsValue = options.getStats ? await options.getStats() : (await options.getBoard()).scoreboard; statsAt = Date.now(); }
        data = statsValue;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(JSON.stringify(scrub(data)));
    } catch { res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ error: "Dashboard data unavailable" })); }
  };
}

/** Creates a server whose data sources can be replaced in tests. */
export function createDashServer(options: DashServerOptions): Server {
  const handler = createDashHandler(options);
  return createServer((req, res) => { void handler(req, res); });
}

function launch(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try { const child = spawn(command, args, { detached: true, stdio: "ignore" }); child.on("error", () => {}); child.unref(); } catch { /* best effort */ }
}

export async function dash(argv: string[]): Promise<number> {
  const workspaces: string[] = [];
  let port = DEFAULT_PORT, host = "127.0.0.1", open = false, readOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-w") workspaces.push(resolve(argv[++i] ?? "."));
    else if (a === "--port") { const n = Number(argv[++i]); if (!Number.isInteger(n) || n < 0 || n > 65535) { console.error(USAGE); return 2; } port = n; }
    else if (a === "--host") { host = argv[++i] ?? ""; if (!host) { console.error(USAGE); return 2; } }
    else if (a === "--open") open = true;
    else if (a === "--read-only") readOnly = true;
    else if (a === "-h" || a === "--help") { console.log(USAGE); return 0; }
    else { console.error(USAGE); return 2; }
  }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(host.toLowerCase().replace(/^\[|\]$/g, ""));
  if (!loopback) console.warn(`orq dash: warning: binding to non-loopback host ${host}; the Host guard still only answers requests addressed to localhost`);
  let latest: Snapshot | undefined;
  const scope = () => boardScope(workspaces, !workspaces.length);
  const token = readOnly ? undefined : randomBytes(32).toString("base64url");
  const server = createDashServer({ workspaces: scope(), token, readOnly, getBoard: async () => latest = await snapshot(scope()),
    getIssues: async () => { const board = latest ?? (latest = await snapshot(scope())); return { issues: assembleIssues(scope(), board), retentionHours: retentionHours() }; },
    getStats: async () => latest?.scoreboard ?? (await snapshot(scope())).scoreboard });
  return await new Promise<number>((resolveExit) => {
    const stop = () => server.close(() => resolveExit(0));
    const fail = (err: Error) => { console.error(`orq dash: ${err.message}`); process.off("SIGINT", stop); process.off("SIGTERM", stop); resolveExit(1); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop); server.once("error", fail);
    server.listen(port, host, () => {
      const address = server.address(); if (!address || typeof address === "string") return;
      const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
      const url = `http://${urlHost}:${address.port}/${token ? `?token=${token}` : ""}`;
      console.log(`orq dash listening at ${url}`);
      if (open) launch(url);
    });
  });
}
