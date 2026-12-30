/** Serves a read only local web view of the board snapshot. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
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
import { recordPick } from "./pick.js";
import { faviconDataUri, mascotSvgs } from "./dash-art.js";
import { inboxSignature, listUnacked, type Listed } from "../inbox.js";

export const USAGE = "orq dash [-w <workspace>]... [--port N] [--host 127.0.0.1] [--open] [--read-only]   local web dashboard";
const DEFAULT_PORT = 4747;
const ACTION_MAX_BYTES = 16 * 1024;
const FOLLOWUP_MAX_BYTES = 8 * 1024;
const STARTUP_OUTPUT_BYTES = 4 * 1024;
const STARTUP_WAIT_MS = 3000;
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

/** One availability row's status text ("off", "blocked until 12/20 10:00 · quota", "on"). Also embedded in the page
 *  via `${rosterStatus}` — keep it self-contained. */
export function rosterStatus(e: { state: string; until?: number; reason?: string }, fmt: (secs: number) => string): string {
  if (e.state === "disabled") return "off";
  if (e.state === "blocked") return "blocked" + (e.until ? " until " + fmt(e.until) : "") + (e.reason ? " · " + e.reason : "");
  return "on";
}

export interface HordeRow { key: string; name: string; target: { agent: string; account?: string }; names: string[]; entries?: RosterEntry[]; state: "enabled" | "disabled" | "blocked"; until?: number; reason?: string; block?: { until: number; reason?: string }; lines: Quota[]; kind: "merged" | "agent" | "account" | "orphan"; parentOff?: boolean; parentBlock?: { until: number; reason?: string } }

/** Builds quota and availability rows from a board snapshot, retaining unmatched quota lines. */
export function hordeRows(roster: RosterEntry[], lines: Quota[], blocks: Record<string, { until: number; reason?: string }>): HordeRow[] {
  const groups = new Map<string, RosterEntry[]>();
  for (const entry of roster) groups.set(entry.agent, [...(groups.get(entry.agent) ?? []), entry]);
  const rows: HordeRow[] = [], used = new Set<Quota>();
  const status = (entries: RosterEntry[]) => entries.some((e) => e.state === "disabled") ? "disabled" as const : entries.some((e) => e.state === "blocked") ? "blocked" as const : "enabled" as const;
  for (const [agent, entries] of groups) {
    const root = entries.find((e) => !e.account), accounts = entries.filter((e) => !!e.account);
    const matched = (name: string) => lines.filter((q) => q.name.split("/")[0] === name);
    if (accounts.length <= 1) {
      const acc = accounts[0], parts = [root, acc].filter((e): e is RosterEntry => !!e), lineNames = [agent, ...(acc ? [acc.name] : [])];
      const ownLines = lines.filter((q) => lineNames.includes(q.name.split("/")[0])); ownLines.forEach((q) => used.add(q));
      const state = status(parts), blocked = parts.find((e) => e.state === "blocked");
      const block = lineNames.map((n) => blocks[n]).find(Boolean);
      rows.push({ key: "m:" + agent, name: acc ? agent + " / " + acc.name : agent, target: { agent }, names: lineNames, entries: parts, state, ...(blocked ? { until: blocked.until, reason: blocked.reason } : {}), ...(block ? { block } : {}), lines: ownLines, kind: "merged" });
    } else {
      const rootState = root?.state ?? "enabled", own = matched(agent); own.forEach((q) => used.add(q));
      const rootBlock = blocks[agent];
      rows.push({ key: "a:" + agent, name: agent, target: { agent }, names: [agent], state: rootState, ...(root?.until ? { until: root.until, reason: root.reason } : {}), ...(rootBlock ? { block: rootBlock } : {}), lines: own, kind: "agent" });
      for (const acc of accounts) {
        const ownLines = matched(acc.name); ownLines.forEach((q) => used.add(q));
        const parentBlock = rootState === "blocked" ? { until: root?.until ?? 0, reason: root?.reason } : undefined;
        rows.push({ key: "c:" + agent + ":" + acc.name, name: acc.name, target: { agent, account: acc.account }, names: [acc.name], state: acc.state === "disabled" ? "disabled" : rootState === "disabled" ? "disabled" : rootState === "blocked" ? "blocked" : acc.state,
          ...(acc.state === "blocked" ? { until: acc.until, reason: acc.reason } : parentBlock ? parentBlock : {}), ...(blocks[acc.name] ? { block: blocks[acc.name] } : {}), lines: ownLines, kind: "account", parentOff: rootState === "disabled", parentBlock });
      }
    }
  }
  for (const q of lines) if (!used.has(q)) rows.push({ key: "o:" + q.name, name: q.name, target: { agent: "" }, names: [], state: "enabled", lines: [q], kind: "orphan" });
  return rows;
}

/** Plans one-row transitions as existing CLI actions, preserving block ordering and exact undo state. */
export function hordeSteps(row: HordeRow, to: string, previous?: HordeRow): { action: string; args: Record<string, unknown> }[] {
  const names = row.names, target = row.target, steps: { action: string; args: Record<string, unknown> }[] = [];
  const off = (t: HordeRow["target"]) => steps.push({ action: "agent.off", args: t });
  const on = (t: HordeRow["target"]) => steps.push({ action: "agent.on", args: t });
  if (to === "off") { off(row.kind === "merged" ? { agent: target.agent } : target); for (const n of names) if (row.block || row.state === "blocked" || previous?.state === "blocked") steps.push({ action: "unblock", args: { name: n } }); }
  else if (to === "on") {
    const targets = row.kind === "merged" ? (row.entries ?? []).filter((e) => e.state === "disabled").map((e) => e.account ? { agent: e.agent, account: e.account } : { agent: e.agent }) : row.state === "disabled" ? [target] : [];
    for (const t of targets) on(t);
    for (const n of names) if (row.block || row.state === "blocked" || row.parentBlock) steps.push({ action: "unblock", args: { name: n } });
  }
  else if (to === "day" || to === "quota") { const name = row.kind === "account" ? row.name : row.target.agent; steps.push({ action: "block", args: { name, ...(to === "day" ? { days: 1 } : { quota: true }) } }); if (row.state === "disabled") on(target); }
  else if (to === "restore" && previous) {
    if (previous.state === "disabled") off(target); else if (row.state === "disabled") on(target);
    for (const n of names) { const old = (previous as HordeRow & { block?: { until: number; reason?: string } }).block; const cur = (row as HordeRow & { block?: { until: number; reason?: string } }).block;
      if (old && old.until * 1000 > Date.now()) steps.push({ action: "block", args: { name: n, until: old.until, reason: old.reason ?? "" } }); else if (!old && cur) steps.push({ action: "unblock", args: { name: n } }); }
  }
  return steps;
}

/** Self-contained row builder embedded in the dashboard page for its polling renderer. */
export function hordeRowsPage(s: { roster?: RosterEntry[]; quota?: { lines: Quota[] }; blocks?: Record<string, { until: number; reason?: string }> }): unknown[] {
  const entries=s.roster||[],lines=(s.quota&&s.quota.lines)||[],groups=new Map<string,RosterEntry[]>(),used=new Set<Quota>(),out: unknown[]=[];
  for(const e of entries)groups.set(e.agent,[...(groups.get(e.agent)||[]),e]);
  const match=(n:string)=>lines.filter(q=>q.name.split('/')[0]===n);
  for(const [agent,es] of groups){const root=es.find(e=>!e.account),accs=es.filter(e=>e.account),st=(xs:RosterEntry[])=>xs.some(e=>e.state==='disabled')?'disabled':xs.some(e=>e.state==='blocked')?'blocked':'enabled';
    if(accs.length<=1){const a=accs[0],names=[agent,...(a?[a.name]:[])],qs=lines.filter(q=>names.includes(q.name.split('/')[0]));qs.forEach(q=>used.add(q));const state=st([root,a].filter(Boolean) as RosterEntry[]),b=[root,a].find(e=>e&&e.state==='blocked');out.push({key:'m:'+agent,name:a?agent+' / '+a.name:agent,target:{agent,...(a?{account:a.account}:{})},names,state,until:b?.until,reason:b?.reason,lines:qs,kind:'merged',block:names.map(n=>(s.blocks||{})[n]).find(Boolean)});
    }else{const state=root?.state||'enabled',qs=match(agent);qs.forEach(q=>used.add(q));out.push({key:'a:'+agent,name:agent,target:{agent},names:[agent],state,until:root?.until,reason:root?.reason,lines:qs,kind:'agent',block:(s.blocks||{})[agent]});for(const a of accs){const own=match(a.name);own.forEach(q=>used.add(q));const parentBlock=state==='blocked'?{until:root?.until,reason:root?.reason}:undefined;out.push({key:'c:'+agent+':'+a.name,name:a.name,target:{agent,account:a.account},names:[a.name],state:a.state==='disabled'||state==='disabled'?'disabled':state==='blocked'?'blocked':a.state,until:a.until||parentBlock?.until,reason:a.reason||parentBlock?.reason,lines:own,kind:'account',parentOff:state==='disabled',parentBlock,block:(s.blocks||{})[a.name]})}}}
  for(const q of lines)if(!used.has(q))out.push({key:'o:'+q.name,name:q.name,target:{},names:[],state:'enabled',lines:[q],kind:'orphan'});return out;
}

const CSS = `
:root{color-scheme:dark light;
  --bg:#18161e;--panel:#221f29;--panel2:#2a2634;--ink:#f0ece0;--ink2:#cac5b8;--mut:#9089a0;--line:#3e3c4c;--line2:#68647c;
  --accent:#6aa531;--accent-dim:#3f6e26;--accent-bright:#9bd14a;--ok:#3fc9a3;--warn:#e2b246;--err:#e14a3c;--wood:#b57b4f;
  --shadow:rgba(0,0,0,.6);--step:4px}
@media(prefers-color-scheme:light){:root{
  --bg:#f0ece0;--panel:#fbfaf4;--panel2:#f3efe2;--ink:#18161e;--ink2:#3e3c4c;--mut:#6b6578;--line:#dcd5c2;--line2:#968f9c;
  --accent:#3f6e26;--accent-dim:#2f5420;--accent-bright:#5c8f2a;--ok:#1c8d74;--warn:#8a6315;--err:#b62a20;--wood:#7a4a26;
  --shadow:rgba(24,22,30,.16)}}
*{box-sizing:border-box}
html,body{max-width:100%;overflow-x:hidden}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums}
.pixel{font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:800;letter-spacing:.5px;text-shadow:2px 2px 0 var(--shadow)}
.trunc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
/* Stepped pixel frame: an outer box (clipped, colored as the border) holds an inner .frame (clipped the same way,
   inset by the outer's padding) so the "border" is an actual filled ring that follows every step, corner included —
   a plain CSS border drawn on a clipped box only covers the straight edges and leaves the notches unbordered. */
.pixel-box{background:var(--line);padding:2px;min-width:0}
.pixel-box,.pixel-box>.frame{clip-path:polygon(0 var(--step),var(--step) var(--step),var(--step) 0,calc(100% - var(--step)) 0,calc(100% - var(--step)) var(--step),100% var(--step),
  100% calc(100% - var(--step)),calc(100% - var(--step)) calc(100% - var(--step)),calc(100% - var(--step)) 100%,
  var(--step) 100%,var(--step) calc(100% - var(--step)),0 calc(100% - var(--step)))}
.pixel-box>.frame{background:var(--panel);padding:16px;height:100%;min-width:0}
header{position:sticky;top:0;background:var(--panel);border-bottom:2px solid var(--line);padding:12px max(20px,calc((100vw - 1320px)/2));z-index:2;
  display:flex;align-items:center;gap:14px;flex-wrap:wrap;max-width:100%}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
#mascot{width:80px;height:96px;flex:none}
#mascot svg{width:100%;height:100%;display:none}
#mascot[data-pose=running] .pose-running,#mascot[data-pose=idle] .pose-idle,#mascot[data-pose=alert] .pose-alert,#mascot[data-pose=offline] .pose-offline{display:block}
h1{margin:0;font-size:19px}
h2{font-size:14px;margin:0 0 12px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink2)}
.status{font-size:12px;color:var(--mut);margin-left:auto;text-align:right}
#offline{display:none;color:var(--err);font-weight:700}
.summary{display:flex;gap:10px;flex-wrap:wrap}
.chip{background:var(--panel2);border:1px solid var(--line);padding:6px 12px;min-width:84px}
.chip .n{display:block;font-size:20px;line-height:1.1}
.chip .lbl{display:block;font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}
.chip.lv-warn .n{color:var(--warn)}.chip.lv-over .n{color:var(--err)}.chip.lv-ok .n{color:var(--ok)}
main{max-width:1320px;margin:auto;padding:20px;display:grid;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr))}
.wide{grid-column:1/-1}
.muted{color:var(--mut)}
.text-err{color:var(--err)}
.group+.group{margin-top:16px}
.ended{margin-top:12px;font-size:12px}.ended summary{cursor:pointer}
.group-head{font-size:12px;color:var(--ink2);margin-bottom:8px;display:flex;gap:8px;align-items:baseline}
.group-head .n{color:var(--mut)}
.agent-grid{display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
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
.agent .foot{display:flex;justify-content:space-between;align-items:center;margin-top:6px;font-size:12px}
.agent .foot .agent-actions{display:flex;gap:5px}
.pill{display:inline-block;padding:1px 7px;font-size:11px;border:1px solid currentColor}
.pill.unreviewed{color:var(--warn);background:color-mix(in srgb,var(--warn) 16%,transparent)}
.row{padding:8px 0;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
#queue.compact .cards{display:flex;align-items:center;gap:8px;font-size:13px}
#queue.compact h2{display:inline;margin:0;font-size:12px}
#queue.compact>.frame{display:flex;align-items:center;gap:10px;padding:10px 16px}
.horde-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:8px}.horde-table{table-layout:auto}.horde-table th{position:static}.horde-table td:first-child{font-weight:600}.horde-table select{max-width:100%;font:inherit;font-size:12px;background:var(--panel2);color:var(--ink);border:1px solid var(--line2);padding:4px}.horde-meter{min-width:130px}.horde-meta{font-size:11px;color:var(--mut);overflow-wrap:anywhere}.horde-sub td:first-child{padding-left:24px;font-weight:400}.horde-cmd{font-size:11px;color:var(--mut);cursor:copy}.horde-shared{font-size:11px;color:var(--warn)}
.qbar{height:9px;background:var(--panel2);border:1px solid var(--line);position:relative}
.qfill{height:100%;background-image:repeating-linear-gradient(90deg,var(--c) 0 6px,transparent 6px 8px)}
.qfill.lv-ok{--c:var(--ok)}.qfill.lv-warn{--c:var(--warn)}.qfill.lv-over{--c:var(--err)}.qfill.lv-unknown{--c:var(--line2)}
.qmeta{font-size:11px;color:var(--mut);white-space:nowrap;text-align:right}
table{width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed}
th,td{text-align:left;border-top:1px solid var(--line);padding:7px 6px;vertical-align:middle}
th{color:var(--mut);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
.apprcell{display:flex;align-items:center;gap:6px;min-width:0}
.apprbar{width:64px;height:8px;background:var(--panel2);border:1px solid var(--line);flex:none}
.apprfill{height:100%;background-image:repeating-linear-gradient(90deg,var(--accent) 0 5px,transparent 5px 7px)}
.scroll{overflow:auto}
.issue-card{padding:10px 0;border-top:1px solid var(--line)}.issue-card:first-child{border-top:0}.issue-head{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}.issue-meta,.front-meta{font-size:12px;color:var(--mut)}
.front-row{margin:8px 0 0 12px;padding:8px;background:var(--panel2);border-left:3px solid var(--line2);min-width:0}.front-title{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.front-details{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:5px;font-size:12px}.level-ok{color:var(--ok)}.level-warn{color:var(--warn)}.level-stop{color:var(--err)}.issue-answer{margin-top:8px}.issue-answer summary{cursor:pointer;color:var(--accent-bright)}.issue-answer pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto;background:var(--panel);padding:8px;font:12px/1.5 ui-monospace,monospace}
.flash{animation:pulse .9s ease-out}
.action{font:inherit;font-size:12px;padding:3px 7px;background:var(--panel2);color:var(--ink);border:1px solid var(--line2);cursor:pointer}.action:disabled{opacity:.45;cursor:not-allowed}.avail-actions{display:flex;gap:4px;flex-wrap:wrap}
#tail-panel{position:fixed;z-index:6;left:16px;right:16px;bottom:16px;max-width:900px;margin:auto;background:var(--panel);color:var(--ink);border:2px solid var(--line2);box-shadow:0 8px 32px var(--shadow);padding:12px}
#tail-panel[hidden]{display:none}#tail-head{display:flex;justify-content:space-between;align-items:center;gap:8px}#tail-notice{color:var(--mut);font-size:12px;margin:5px 0}#tail-output{white-space:pre-wrap;overflow-wrap:anywhere;max-height:min(55vh,520px);overflow:auto;margin:0;background:var(--panel2);padding:9px;font:12px/1.5 ui-monospace,monospace}
#toast{position:fixed;right:16px;bottom:16px;z-index:5;max-width:min(520px,90vw);background:var(--panel);border:2px solid var(--line2);padding:10px 14px;white-space:pre-wrap;display:none;box-shadow:0 4px 18px var(--shadow)}
dialog{max-width:min(620px,94vw);width:94vw;background:var(--panel);color:var(--ink);border:2px solid var(--line2);padding:18px;box-shadow:0 8px 32px var(--shadow)}dialog::backdrop{background:rgba(0,0,0,.65)}dialog label{display:block;margin:10px 0 5px;font-size:13px;color:var(--ink2)}dialog textarea,dialog select{width:100%;font:inherit;background:var(--panel2);color:var(--ink);border:1px solid var(--line2);padding:8px}dialog textarea{resize:vertical;min-height:150px}dialog .dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
@keyframes pulse{0%{box-shadow:0 0 0 2px var(--accent-bright)}100%{box-shadow:0 0 0 0 transparent}}
@media(prefers-reduced-motion:reduce){.flash{animation:none}}
@media(max-width:780px){main{grid-template-columns:1fr;padding:12px}.wide{grid-column:auto}header{padding:12px}.pixel-box>.frame{padding:12px}}
@media(max-width:620px){.horde-table,.horde-table tbody{display:block}.horde-table thead{position:absolute;clip:rect(0 0 0 0);clip-path:inset(50%);height:1px;width:1px;overflow:hidden}.horde-table tr{display:grid;grid-template-columns:1fr 1fr;border-top:1px solid var(--line);padding:6px 0}.horde-table td{width:auto!important;border:0;padding:4px}.horde-table td:first-child{grid-column:1/-1}.horde-table td:nth-child(4){grid-column:1}.horde-table td:nth-child(5){grid-column:2;grid-row:3}.horde-meter{min-width:0}}
@media(max-width:420px){#mascot{width:64px;height:77px}h1{font-size:16px}.chip{min-width:72px;padding:6px 9px}}
`;

export const DASH_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>orq dashboard</title><link rel="icon" href="${faviconDataUri()}">
<style>${CSS}</style></head><body data-actions="enabled">
<header>
<div class="brand"><div id="mascot" data-pose="idle">${mascotSvgs()}</div><h1 class="pixel">orq dashboard</h1></div>
<div class="summary">
<div class="chip" id="chip-agents"><span class="n" id="n-agents">0</span><span class="lbl">Running</span></div>
<div class="chip" id="chip-queue"><span class="n" id="n-queue">0</span><span class="lbl">Queued</span></div>
<div class="chip" id="chip-ci"><span class="n" id="n-ci">0</span><span class="lbl">CI red</span></div>
<div class="chip" id="chip-quota"><span class="n" id="n-quota">—</span><span class="lbl" id="l-quota">Tightest quota</span></div>
</div>
<div class="status"><span id="offline">Offline · reconnecting</span><span id="updated">Waiting for data…</span></div>
</header>
<main>
<section id="queue" class="wide pixel-box"><div class="frame"><h2>Test queue</h2><div class="cards"></div></div></section>
<section id="agents" class="wide pixel-box"><div class="frame"><h2>Agents</h2><div class="cards"></div></div></section>
<section id="inbox" class="wide pixel-box"><div class="frame"><h2>Inbox</h2><div class="cards"></div></div></section>
<section id="horde" class="wide pixel-box"><div class="frame"><div class="horde-head"><h2>The horde</h2><label><input id="horde-cli-toggle" type="checkbox"> Show CLI commands</label></div><table class="horde-table"><thead><tr><th>Name</th><th>5h</th><th>Week</th><th>State</th><th>Control</th></tr></thead><tbody></tbody></table></div></section>
<section id="ci" class="pixel-box"><div class="frame"><h2>CI</h2><div class="cards"></div></div></section>
<section id="scoreboard" class="wide pixel-box"><div class="frame"><h2>Scoreboard · 7 days</h2><div class="scroll"></div></div></section>
<section id="issues" class="wide pixel-box"><div class="frame"><h2>Issues</h2><div class="cards"></div></div></section>
<section id="tools" class="wide pixel-box"><div class="frame"><h2>Tools</h2><button id="gc" class="action" type="button">GC report</button></div></section>
</main>
<section id="tail-panel" role="region" tabindex="-1" aria-label="Agent tail" hidden><div id="tail-head"><strong id="tail-title">Agent tail</strong><button id="tail-close" class="action" type="button" aria-label="Close agent tail">Close</button></div><div id="tail-notice" role="status"></div><pre id="tail-output"></pre></section>
<div id="toast" role="status" aria-live="polite"></div>
<script>
${dur}
${quotaLevel}
${posture}
${splitAgents}
${shortWorkspace}
${quotaMetric}
${liveSecs}
${scoreCols}
${rosterStatus}
let endedOpen=false,online=true,lastSnapshot=null;
let tailUnit=null,tailTimer=null,tailBusy=false,tailGeneration=0;
let actionToken=document.body.dataset.actions==='enabled'?new URLSearchParams(location.search).get('token'):null;if(location.search){history.replaceState(null,'',location.pathname+location.hash)}
const el=(tag,cls,text,title)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);if(title)n.title=title;return n};
function toast(text){const n=document.getElementById('toast');n.textContent=text;n.style.display='block';clearTimeout(toast.timer);toast.timer=setTimeout(()=>n.style.display='none',4500)}
async function action(name,args={}){if(!actionToken){toast('Actions need a token URL from this orq dash run');return null}try{const r=await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json','X-Orq-Token':actionToken},body:JSON.stringify({action:name,...args})});const data=await r.json();if(!data.command||!r.ok)toast(data.output||data.error||'Done');if(r.ok&&(!data.command||args.confirm)){const b=await fetch('/api/board',{cache:'no-store'});if(b.ok)update(await b.json());const i=await fetch('/api/issues',{cache:'no-store'});if(i.ok)renderIssues(await i.json())}return data}catch{toast('Action failed · dashboard offline');return null}}
async function workAction(name,args,label){
  const preview=await action(name,{...args,preview:true});
  if(!preview?.ok||!preview.command){toast(preview?.error||'Could not preview action');return}
  const followup=preview.followupFile?'\\n\\nThis creates '+preview.followupFile+' in the issue folder.':'';
  if(!confirm('Run this command?\\n\\n'+preview.command+followup))return;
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
const pctOf=v=>{const n=/^(\\d+)%?$/.exec(v)?.[1];return n===undefined?undefined:Number(n)};
const prevState=new Map(), prevLevel=new Map();
function flash(node){if(!node)return;node.classList.remove('flash');void node.offsetWidth;node.classList.add('flash')}
function setText(id,value){const node=document.getElementById(id);if(!node)return;const v=String(value);if(node.dataset.v!==undefined&&node.dataset.v!==v)flash(node.parentElement||node);node.dataset.v=v;node.textContent=v}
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
function renderAgents(s){const active=document.activeElement,focusedUnit=active?.dataset?.tailUnit;const c=box('agents');c.replaceChildren();const {live,ended}=splitAgents(s.agents||[]),groups=new Map();
  for(const a of live){const k=shortWorkspace(a.workspace)+' · '+(a.title||'No conductor');if(!groups.has(k))groups.set(k,[]);groups.get(k).push(a)}
  for(const [name,items] of groups){
    const head=el('div','group-head');head.append(el('span','',name),el('span','n','· '+items.length));
    const g=el('div','group'),grid=el('div','agent-grid');g.append(head,grid);
    for(const a of items){
      const cls=agentClass(a.state),card=el('div','agent '+cls),top=el('div','top');card.dataset.unit=a.unit;
      top.append(el('span','dot'),el('b','',a.display||a.agent||'?',a.agent),el('span','muted model trunc',a.model||'',a.model));
      const quiet=a.state==='running'&&a.inactiveForMs!==undefined?' · no activity '+dur(Math.floor(a.inactiveForMs/1000)):'';
      const sub=el('div','sub',a.issue+'/'+a.label+(a.activity?' · '+a.activity:'')+quiet);
      const foot=el('div','foot'),secs=el('span','agent-state',a.state+' · '+dur(liveSecs(a.secs||0,a.state,Date.parse(s.at),Date.now(),online)));
      foot.append(secs);
      const actions=el('span','agent-actions'),tail=el('button','action','Tail');tail.type='button';tail.dataset.tailUnit=a.unit;tail.setAttribute('aria-label','Tail '+(a.display||a.agent||'agent'));const inScope=Array.isArray(s.workspaces)&&s.workspaces.includes(a.workspace);tail.disabled=!inScope;tail.title=inScope?'Tail agent output':'Agent belongs to a workspace outside this dash';tail.addEventListener('mousedown',event=>{if(event.button===0&&!tail.disabled){event.preventDefault();openTail(a)}});tail.addEventListener('click',event=>{if(event.detail===0&&!tail.disabled)openTail(a)});actions.append(tail);foot.append(actions);
      if((s.fronts||[]).some(f=>f.unreviewed&&f.workspace===a.workspace&&f.name===a.issue))foot.append(el('span','pill unreviewed','Unreviewed'));
      card.append(top,sub,foot);
      if(prevState.get(a.unit)!==undefined&&prevState.get(a.unit)!==a.state)flash(card);
      prevState.set(a.unit,a.state);
      grid.append(card);
    }
    c.append(g);
  }
  if(!live.length)c.append(el('div','muted','No live agents'));
  if(ended.length){
    const d=el('details','ended');d.open=endedOpen;d.addEventListener('toggle',()=>{endedOpen=d.open});
    d.append(el('summary','muted',ended.length+' ended in the last 24h'));
    for(const a of ended){const r=el('div','row'),st=endText[a.state]||a.state;
      r.append(el('b','',a.issue+'/'+a.label),el('span','muted',' · '+(a.display||a.agent||'?')+' · '),
        el('span',a.state==='ok'?'':'text-err',st),el('span','muted',' · '+dur(a.age||0)+' ago'));d.append(r)}
    c.append(d)}if(focusedUnit){const button=[...c.querySelectorAll('[data-tail-unit]')].find(n=>n.dataset.tailUnit===focusedUnit);if(button)button.focus()}}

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

const hordeRowsPage=${hordeRowsPage};
const hordeBusy=new Set(),hordeNodes=new Map(),hordePrevious=new Map();
let showHordeCli=false;
function hordeReset(q,kind){const n=kind==='5h'?q.reset5h:q.resetWeek;return n?new Date(n*1000).toLocaleString([],{weekday:kind==='week'?'short':undefined,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):''}
function hordeMeter(q,kind){if(!q)return el('span','muted','no quota data');const v=String(kind==='5h'?q.five:q.week),pct=pctOf(v),lv=quotaLevel(v),wrap=el('div','horde-meter'),bar=qbar(pct,lv),meta=el('div','horde-meta',quotaMetric(kind,v)+(hordeReset(q,kind)?' · '+hordeReset(q,kind):''));wrap.append(bar,meta);return wrap}
function hordePageRows(s){const entries=s.roster||[],lines=(s.quota&&s.quota.lines)||[],groups=new Map(),used=new Set(),out=[];for(const e of entries){if(!groups.has(e.agent))groups.set(e.agent,[]);groups.get(e.agent).push(e)}const match=n=>lines.filter(q=>q.name.split('/')[0]===n);for(const [agent,es] of groups){const root=es.find(e=>!e.account),accs=es.filter(e=>e.account),st=xs=>xs.some(e=>e.state==='disabled')?'disabled':xs.some(e=>e.state==='blocked')?'blocked':'enabled';if(accs.length<=1){const a=accs[0], names=[agent,...(a?[a.name]:[])], qs=lines.filter(q=>names.includes(q.name.split('/')[0]));qs.forEach(q=>used.add(q));const state=st([root,a].filter(Boolean)),b=[root,a].find(e=>e&&e.state==='blocked');out.push({key:'m:'+agent,name:a?agent+' / '+a.name:agent,target:{agent,...(a?{account:a.account}:{})},names,state,until:b&&b.until,reason:b&&b.reason,lines:qs,kind:'merged',block:names.map(n=>(s.blocks||{})[n]).find(Boolean)})}else{const state=root?root.state:'enabled',qs=match(agent);qs.forEach(q=>used.add(q));out.push({key:'a:'+agent,name:agent,target:{agent},names:[agent],state,until:root&&root.until,reason:root&&root.reason,lines:qs,kind:'agent',block:(s.blocks||{})[agent]});for(const a of accs){const own=match(a.name);own.forEach(q=>used.add(q));const parentBlock=state==='blocked'?{until:root.until,reason:root.reason}:null;out.push({key:'c:'+agent+':'+a.name,name:a.name,target:{agent,account:a.account},names:[a.name],state:a.state==='disabled'||state==='disabled'?'disabled':state==='blocked'?'blocked':a.state,until:a.until||(parentBlock&&parentBlock.until),reason:a.reason||(parentBlock&&parentBlock.reason),lines:own,kind:'account',parentOff:state==='disabled',parentBlock,block:(s.blocks||{})[a.name]})}}}for(const q of lines)if(!used.has(q))out.push({key:'o:'+q.name,name:q.name,target:{},names:[],state:'enabled',lines:[q],kind:'orphan'});return out}
function hordeState(row){if(row.state==='disabled')return 'off'+(row.block?' · block also active':'');if(row.state==='blocked')return rosterStatus({state:'blocked',until:row.until,reason:row.reason},t=>new Date(t*1000).toLocaleString());if(row.parentOff)return 'off · agent '+row.name+' is off';if(row.parentBlock)return 'blocked via agent';return 'on'+(row.shared?' · block also affects '+row.shared:'')}
async function hordeChange(row,select){if(hordeBusy.has(row.key))return;hordeBusy.add(row.key);const target=select.value,steps=target==='on'?(row.state==='disabled'?[{action:'agent.on',args:row.target}]:[]).concat(row.names.filter(n=>row.block).map(name=>({action:'unblock',args:{name}}))):target==='off'?[{action:'agent.off',args:row.target},...row.names.filter(n=>row.block).map(name=>({action:'unblock',args:{name}}))]:[{action:'block',args:{name:row.kind==='account'?row.name:row.target.agent,...(target==='day'?{days:1}:target==='quota'?{quota:true}:{})}},...(row.state==='disabled'?[{action:'agent.on',args:row.target}]:[])];let failure='';for(const step of steps){const result=await action(step.action,step.args);if(!result||!result.ok){failure=result&&(result.output||result.error)||'Action failed';break}}const r=await fetch('/api/board',{cache:'no-store'});if(r.ok){const next=await r.json();update(next);const actual=hordePageRows(next).find(x=>x.key===row.key);toast(failure?'Failed: '+failure+' · now '+(actual?hordeState(actual):'row missing'):('Updated · '+(actual?hordeState(actual):'state refreshed')))}else toast('Action failed · dashboard offline');hordeBusy.delete(row.key)}
function renderHorde(s){const body=document.querySelector('#horde tbody'),rows=hordeRowsPage(s),keep=new Set(rows.map(x=>x.key));body.querySelectorAll('.horde-sub').forEach(n=>n.remove());for(const row of rows){row.shared=(row.names||[]).flatMap(name=>rows.filter(other=>other!==row&&(other.names||[]).includes(name)).map(other=>other.name)).join(', ')}for(const [k,n] of hordeNodes)if(!keep.has(k)){n.remove();hordeNodes.delete(k)}for(const row of rows){let tr=hordeNodes.get(row.key);if(!tr){tr=el('tr');tr.dataset.key=row.key;const name=el('td'),five=el('td'),week=el('td'),state=el('td'),control=el('td'),select=el('select');select.setAttribute('aria-label','Control '+row.name);for(const [v,l] of [['on','On'],['quota','Off until quota reset'],['day','Off for 1 day'],['off','Off']]){const o=el('option','',l);o.value=v;select.append(o)}select.addEventListener('change',()=>hordeChange(hordeNodes.get(row.key).dataset.rowData,select));control.append(select);tr.append(name,five,week,state,control);hordeNodes.set(row.key,tr)}tr.dataset.rowData=row;tr.cells[0].textContent=row.name;tr.cells[1].replaceChildren(...row.lines.slice(0,1).map(q=>hordeMeter(q,'5h')));tr.cells[2].replaceChildren(...row.lines.slice(0,1).map(q=>hordeMeter(q,'week')));if(!row.lines.length){tr.cells[1].textContent='no quota data';tr.cells[2].textContent='no quota data'}tr.cells[3].textContent=hordeState(row);const select=tr.cells[4].firstChild;select.disabled=!actionToken||row.kind==='orphan';select.title=select.disabled?(!actionToken?'Open the token URL printed by this orq dash run to enable actions':'Actions are disabled for this row'):'';if(document.activeElement!==select){const old=select.value;select.replaceChildren();if(row.state==='blocked'){const blocked=el('option','','Blocked until '+hordeState(row));blocked.value='blocked';blocked.disabled=true;select.append(blocked)}for(const [v,l] of [['on','On'],['quota','Off until quota reset'],['day','Off for 1 day'],['off','Off']]){const o=el('option','',l);o.value=v;o.disabled=v==='quota'&&!row.lines.some(q=>q.reset5h||q.resetWeek);select.append(o)}select.value=['on','off','quota','day'].includes(old)?old:row.state==='disabled'?'off':'on';if(select.value==='quota'&&select.options[select.selectedIndex].disabled)select.value=row.state==='disabled'?'off':'on'}if(showHordeCli&&row.kind!=='orphan'){let cmd=tr.querySelector('.horde-cmd');if(!cmd){cmd=el('code','horde-cmd');tr.cells[0].append(document.createElement('br'),cmd)}cmd.textContent='orq agent off '+row.target.agent+(row.target.account?' '+row.target.account:'')+' · orq agent on '+row.target.agent+(row.target.account?' '+row.target.account:'');cmd.onclick=()=>navigator.clipboard?.writeText(cmd.textContent).then(()=>flash(cmd),()=>{})}else tr.querySelector('.horde-cmd')?.remove();body.append(tr);for(const q of row.lines.slice(1)){const sub=el('tr','horde-sub'),name=el('td','',q.name),five=el('td'),week=el('td'),state=el('td','muted','quota line'),control=el('td','muted','');five.append(hordeMeter(q,'5h'));week.append(hordeMeter(q,'week'));sub.append(name,five,week,state,control);body.append(sub)}}}

function renderCi(s){const c=box('ci');c.replaceChildren();const entries=(s.ci&&s.ci.entries)||[];
  for(const e of entries){const r=el('div','row'),state=String(e.state||'unknown');
    r.append(el('b','',e.issue+' · '+(e.repo||'')),el('span',state==='failed'?'text-err':'muted',' · '+state));c.append(r)}
  if(!entries.length)c.append(el('div','muted',s.ci&&s.ci.age===undefined?'Collecting…':'No CI data'))}

const COL_TITLE={Rounds:'Fix/review iterations on the same front; blank for impl rows',Approved:"Review's verdict rate; blank for fix/review rows"};
function drawStats(rows){const scoreboard=box('scoreboard');scoreboard.replaceChildren();
  const table=el('table'),head=el('tr');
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

function renderIssues(payload){const c=box('issues');c.replaceChildren();const issues=payload.issues||[],keep=(payload.retentionHours||24)*3600000;
  const visible=issues.filter(i=>!i.ended||(i.age||0)<=keep);if(!visible.length){c.append(el('div','muted','No issues'));return}
  for(const issue of visible){const card=el('div','issue-card'),head=el('div','issue-head');head.append(el('b','pixel',issue.name),el('span','issue-meta',shortWorkspace(issue.workspace)),el('span','issue-meta',issue.owner?'Owner · '+issue.owner:''));
    if(issue.owner)head.append(actionButton('Release claim','claim.release',{id:issue.id,workspace:issue.workspace},
      'Release '+issue.name+' in '+shortWorkspace(issue.workspace)+'? Current owner: '+issue.owner));
    const age=issue.age?dur(issue.age/1000)+' ago':'';if(age)head.append(el('span','issue-meta',age));card.append(head);
    if(issue.plan&&issue.plan.title)card.append(el('div','issue-meta',issue.plan.title));
    const pending=(issue.plan&&issue.plan.pendingDecisions)||[];if(pending.length)card.append(el('div','pill unreviewed','Decisions · '+pending.length));
    const fronts=issue.fronts||[];if(!fronts.length)card.append(el('div','issue-meta','No fronts recorded'));
    for(const f of fronts){const row=el('div','front-row'),title=el('div','front-title');title.append(el('b','',f.branch||f.worktree.split(/[\\/]/).pop()||'Front'),el('span','issue-meta',f.head?f.head.slice(0,10):''));
      if(f.level)title.append(el('span','level-'+f.level,'Rounds '+(f.rounds??0)+'/'+(f.max??'?')));
      if(f.verify)title.append(el('span',f.verify.result==='pass'?'pill':'pill unreviewed','Verify · '+f.verify.result+(f.verify.at?' · '+new Date(f.verify.at).toLocaleString():'')));
      if(f.review)title.append(el('span',f.review.verdict==='approved'?'pill':'pill unreviewed','Review · '+f.review.verdict+' · '+f.review.agent));
      if(f.unreviewed)title.append(el('span','pill unreviewed','Unreviewed'));
      const unavailable=f.actionUnavailable||{};title.append(workButton('Verify','verify',{id:issue.id,workspace:issue.workspace,front:f.worktree},unavailable.verify),workButton('Re-pick reviewer','review.repick',{id:issue.id,workspace:issue.workspace,front:f.worktree},unavailable.repick),workButton('Resume…','agent.resume',{id:issue.id,workspace:issue.workspace,front:f.worktree},unavailable.resume));
      row.append(title);const meta=el('div','front-details');const path=el('code','trunc',f.worktree,f.worktree);path.style.maxWidth='min(72vw,800px)';path.title=f.worktree;
      const copy=el('button','','Copy path');copy.type='button';copy.addEventListener('click',()=>navigator.clipboard.writeText(f.worktree));meta.append(path,copy);
      if(f.pr!==undefined){const repo=(issue.githubRepo||'');if(repo){const a=el('a','','PR #'+f.pr);a.href='https://github.com/'+repo+'/pull/'+encodeURIComponent(f.pr);a.target='_blank';a.rel='noreferrer';meta.append(a)}else meta.append(el('span','','PR #'+f.pr));if(f.ciState)meta.append(el('span','issue-meta','CI · '+f.ciState))}
      row.append(meta);
      if(f.answer){const details=el('details','issue-answer'),summary=el('summary','',f.answer),body=el('pre','muted','Open to load answer…');details.append(summary,body);let loaded=false;details.addEventListener('toggle',async()=>{if(!details.open||loaded)return;loaded=true;try{const r=await fetch('/api/issues/'+encodeURIComponent(issue.id)+'/answer?file='+encodeURIComponent(f.answer),{cache:'no-store'});body.textContent=r.ok?await r.text():'Answer unavailable'}catch{body.textContent='Answer unavailable'}});row.append(details)}
      card.append(row)}
    if(issue.ended){const d=el('details','ended');d.append(el('summary','muted','Ended issue'));d.append(card);c.append(d)}else c.append(card)
  }}

function update(s){
  lastSnapshot=s;
  renderQueue(s);renderAgents(s);renderHorde(s);renderCi(s);drawStats(s.scoreboard||[]);
  const runningAgents=(s.agents||[]).filter(a=>a.state==='running').length;
  const failedAgents=splitAgents(s.agents||[]).ended.filter(a=>a.state==='fail'||a.state==='died'||a.state==='killed').length;
  const queueSize=((s.queue&&s.queue.holders)||[]).length+((s.queue&&s.queue.waiters)||[]).length;
  const redCi=((s.ci&&s.ci.entries)||[]).filter(e=>e.state==='failed').length;
  let tightest,tightestName;
  for(const q of (s.quota&&s.quota.lines)||[]){if(q.off)continue;
    for(const [pct,lv] of [[pctOf(q.five),quotaLevel(String(q.five))],[pctOf(q.week),quotaLevel(String(q.week))]]){
      if(pct===undefined)continue;
      if(tightest===undefined||pct>tightest){tightest=pct;tightestName=q.name}
    }
  }
  const tightestLv=tightest===undefined?'unknown':quotaLevel(String(tightest));
  setText('n-agents',runningAgents);setText('n-queue',queueSize);setText('n-ci',redCi);
  setText('n-quota',tightest===undefined?'—':tightest+'%'+(tightestName?' · '+tightestName:''));
  for(const [id,lv] of [['chip-agents',runningAgents>0?'ok':'unknown'],['chip-queue','unknown'],['chip-ci',redCi>0?'over':'unknown'],['chip-quota',tightestLv]]){
    const chip=document.getElementById(id);chip.className='chip'+(lv&&lv!=='unknown'?' lv-'+lv:'')
  }
  document.getElementById('mascot').dataset.pose=posture({runningAgents,redCi,failedAgents,tightest:tightestLv});
  document.getElementById('updated').textContent='Last updated · '+new Date(s.at).toLocaleTimeString();
  document.getElementById('offline').style.display='none';
}
async function poll(){try{const r=await fetch('/api/board',{cache:'no-store'});if(!r.ok)throw Error();online=true;update(await r.json())}
  catch{online=false;document.getElementById('offline').textContent='Offline · the orchestra has gone quiet, reconnecting…';document.getElementById('offline').style.display='inline';document.getElementById('updated').textContent='';document.getElementById('mascot').dataset.pose='offline';setTimeout(poll,3000);return}
  setTimeout(poll,3000)}
async function pollStats(){try{const r=await fetch('/api/stats',{cache:'no-store'});if(r.ok)drawStats(await r.json())}catch{}setTimeout(pollStats,15000)}
async function pollIssues(){try{const r=await fetch('/api/issues',{cache:'no-store'});if(r.ok)renderIssues(await r.json())}catch{}setTimeout(pollIssues,15000)}
async function pollInbox(){try{const r=await fetch('/api/inbox',{cache:'no-store'});if(r.ok)renderInbox(await r.json())}catch{}setTimeout(pollInbox,5000)}
setInterval(tickAgents,1000);
poll();pollStats();pollIssues();pollInbox();
const cliToggle=document.getElementById('horde-cli-toggle');try{showHordeCli=localStorage.getItem('orq-horde-cli')==='true';cliToggle.checked=showHordeCli}catch{}cliToggle.addEventListener('change',()=>{showHordeCli=cliToggle.checked;try{localStorage.setItem('orq-horde-cli',String(showHordeCli))}catch{}if(lastSnapshot)renderHorde(lastSnapshot)});document.getElementById('gc').disabled=!actionToken;document.getElementById('gc').title=actionToken?'Show safe GC dry-run report':'Open the token URL printed by this orq dash run to enable actions';document.getElementById('gc').addEventListener('click',async()=>{const report=await action('gc');if(report&&report.ok&&confirm('Apply GC and remove the items listed as removable or archivable?'))action('gc',{confirm:true})});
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
  const agent = board.agents.find((item) => item.unit === unit);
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

/** Reads and scrubs the last complete lines in the launch log, within the startup output limit. */
function startupOutput(logPath: string): string {
  try {
    const fd = openSync(logPath, "r");
    try {
      const { size } = fstatSync(fd);
      const offset = Math.max(0, size - STARTUP_OUTPUT_BYTES);
      const buffer = Buffer.alloc(size - offset);
      const length = readSync(fd, buffer, 0, buffer.length, offset);
      const tail = buffer.toString("utf8", 0, length);
      return String(scrub((offset ? tail.replace(/^[^\n]*(?:\n|$)/, "") : tail).trim()));
    } finally { closeSync(fd); }
  } catch { return ""; }
}

type StartupResult = { ok: true; output: string } | { ok: true; pid: number; started: "artifact" | "timeout" } | { ok: false; error: string };

/** Reports launcher refusals until the new job appears or the startup window elapses. */
function startAction(preview: WorkPreview, issueDir: string, spawner: NonNullable<DashServerOptions["spawnAction"]>): Promise<StartupResult> {
  const artifacts = [".job.json", ".pid"].map((suffix) => preview.prefix + suffix);
  const before = artifacts.map(artifactStamp);
  const hasNewArtifact = () => artifacts.some((path, i) => {
    const stamp = artifactStamp(path);
    return stamp !== undefined && stamp !== before[i];
  });
  const logPath = join(issueDir, `${basename(preview.prefix)}.dash-${randomBytes(8).toString("hex")}.log`);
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
      const output = startupOutput(logPath);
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
    }, STARTUP_WAIT_MS);
    child.once("exit", exited);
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

type WorkPreview = { args: string[]; cwd?: string; command: string; prefix: string; pick?: string; followupPath?: string; at: number };

/** Builds and optionally starts one work action using the current snapshot and the front's recorded run metadata. */
async function workAction(action: DashAction, options: DashServerOptions, previews: Map<string, WorkPreview>): Promise<{ status: number; body: Record<string, unknown> }> {
  const only = (...keys: string[]) => Object.keys(action).every((key) => ["action", "preview", "confirm"].includes(key) || keys.includes(key));
  if (!["verify", "review.repick", "agent.resume"].includes(action.action)) return { status: 400, body: { ok: false, error: "Unknown action" } };
  if (action.preview !== true && action.confirm !== true) return { status: 400, body: { ok: false, error: "Preview or confirmation required" } };
  const keys = action.action === "agent.resume" ? ["id", "workspace", "front", "reason", "prompt"] : ["id", "workspace", "front"];
  if (!only(...keys)) return { status: 400, body: { ok: false, error: "Unexpected action argument" } };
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
    for (const [oldKey, old] of previews) if (Date.now() - old.at > 5 * 60_000) previews.delete(oldKey);
    while (previews.size >= 32) previews.delete(previews.keys().next().value!);
    previews.set(key, { args, cwd, command, prefix, pick, followupPath, at: Date.now() });
    return { status: 200, body: { ok: true, command, ...(followupPath ? { followupFile: basename(followupPath) } : {}) } };
  }
  const preview = previews.get(key);
  previews.delete(key);
  if (!preview || Date.now() - preview.at > 5 * 60_000) return { status: 400, body: { ok: false, error: "No valid preview for this target; preview the action again" } };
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
    result = await startAction(preview, target.dir, options.spawnAction ?? spawnCli);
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
    if (typeof action.until === "number" && action.days === undefined && action.quota === undefined && Number.isFinite(action.until) && action.until * 1000 > Date.now() && action.until * 1000 <= Date.now() + 365 * 86400_000) {
      const d = new Date(Math.ceil(action.until / 60) * 60_000);
      const pad = (n: number) => String(n).padStart(2, "0");
      args.push("--until", `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
    } else if (action.quota === true && action.days === undefined && action.until === undefined) args.push("--quota");
    else if (action.days === 1 && action.quota !== true && action.until === undefined) args.push("--days", "1");
    else return { ok: false, output: "Choose a one day block or quota reset" };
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

/** Creates the dashboard handler with token and same-origin authorization for its small action API. */
export function createDashHandler(options: DashServerOptions) {
  let statsAt = 0, statsValue: unknown, issuesAt = 0, issuesValue: unknown;
  let inboxAt = 0, inboxSig = "", inboxValue: { events: InboxEvent[]; total: number } | undefined;
  let conductorNames = new Map<string, string>();
  const workPreviews = new Map<string, WorkPreview>();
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
        if (["verify", "review.repick", "agent.resume"].includes(body.value!.action)) {
          const result = await workAction(body.value!, options, workPreviews);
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
    if (path === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'", "X-Frame-Options": "DENY" }); res.end(options.readOnly ? DASH_HTML.replace('data-actions="enabled"', 'data-actions="disabled"') : DASH_HTML); return; }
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
        const board = await options.getBoard();
        conductorNames = new Map((board.conductors ?? []).map((conductor) => [conductor.id, conductor.name]));
        data = board;
      }
      else if (path === "/api/issues") {
        if (!issuesValue || Date.now() - issuesAt > 3000) { issuesValue = options.getIssues ? await options.getIssues() : []; issuesAt = Date.now(); }
        data = withWorkAvailability(issuesValue);
      } else if (path === "/api/inbox") {
        const workspaces = options.workspaces ?? [], sig = `${inboxSignature()}|${workspaces.join(",")}`;
        if (!inboxValue || inboxSig !== sig || Date.now() - inboxAt >= 15_000) {
          const all = options.getInbox ? await options.getInbox() : undefined;
          const source = all?.events ?? listUnacked(workspaces);
          const events = source.toSorted((a, b) => Number(b.loud) - Number(a.loud) || b.at - a.at).slice(0, 100)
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
