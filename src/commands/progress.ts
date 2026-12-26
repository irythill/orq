/** Prints normalized live run progress, optionally following changes. */
import { resolve } from "node:path";
import { progressAgentRows, boardScope } from "./board.js";
import { expand } from "../paths.js";
import { collectProgress, inactivityMs, type Progress } from "../progress.js";

export const USAGE = "orq progress [-w <workspace>]... [--issue <ID>] [--json] [--watch [--interval <s>]]   live run progress";
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const key = (p: Progress) => `${p.phase}|${p.state}|${p.status ?? ""}|${p.activity ?? ""}`;
const duration = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h${Math.floor(s % 3600 / 60)}m`; };
const line = (p: Progress, now: number) => `${p.phase} ${p.agent ?? "?"} ${p.issue ?? "?"} · ${duration(now - (p.startedAt ?? now))} · ${p.state}${p.state === "ended" && p.status ? ` (${p.status})` : ""}`
  + (p.activity ? ` · ${p.activity}` : "") + (p.state === "running" && inactivityMs(now, p.activityAt) !== undefined ? ` · no activity seen for ${duration(inactivityMs(now, p.activityAt)!)}` : "");

/** One watch iteration: changed live rows and one terminal row for each previously seen unit. */
export function progressWatchStep(seen: Map<string, string>, rows: Progress[]): Progress[] {
  const live = new Set(rows.filter((p) => ["running", "idle", "blocked", "queued"].includes(p.state)).map((p) => p.unit));
  const out: Progress[] = [];
  for (const p of rows) {
    const active = live.has(p.unit), prior = seen.get(p.unit), next = key(p);
    if (active && prior !== next) { out.push(p); seen.set(p.unit, next); }
    else if (!active && prior !== undefined) { out.push(p); seen.delete(p.unit); }
  }
  for (const unit of [...seen.keys()]) if (!rows.some((p) => p.unit === unit)) seen.delete(unit);
  return out;
}

/** Rebuild the board-equivalent scope each watch tick and retain runs awaiting their end line. */
export function progressScope(workspaces: string[], implicit: boolean, retained: Iterable<string> = []): string[] {
  return [...new Set([...boardScope(workspaces, implicit), ...retained])];
}

/** Parse and run `orq progress`. */
export async function progress(argv: string[]): Promise<number> {
  const workspaces: string[] = []; let issue: string | undefined, json = false, watch = false, interval = 5;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-w") { if (!argv[i + 1] || argv[i + 1].startsWith("-")) { console.error(USAGE); return 2; } workspaces.push(resolve(expand(argv[++i]))); }
    else if (a === "--issue") { if (!argv[i + 1] || argv[i + 1].startsWith("-")) { console.error(USAGE); return 2; } issue = argv[++i]; }
    else if (a === "--json") json = true;
    else if (a === "--watch") watch = true;
    else if (a === "--interval") { const n = Number(argv[i + 1]); if (!argv[i + 1] || !Number.isFinite(n)) { console.error(USAGE); return 2; } interval = Math.max(1, n); i++; }
    else { console.error(USAGE); return 2; }
  }
  const implicit = workspaces.length === 0, seen = new Map<string, string>(), retained = new Map<string, string>();
  const show = async () => {
    const scope = progressScope(workspaces, implicit, retained.values());
    const now = Date.now(), rows = await progressAgentRows(now, scope), all = collectProgress(scope, rows, now)
      .filter((p) => !issue || p.issue?.toLowerCase() === issue.toLowerCase());
    if (!watch) {
      const live = all.filter((p) => ["running", "idle", "blocked", "queued"].includes(p.state));
      if (!live.length) { console.log("no live runs"); return; }
      if (json) console.log(JSON.stringify(live)); else live.forEach((p) => console.log(line(p, Date.now())));
      return;
    }
    for (const p of all) if (["running", "idle", "blocked", "queued"].includes(p.state) && p.workspace) retained.set(p.unit, p.workspace);
    const changed = progressWatchStep(seen, all);
    for (const p of changed) {
      if (p.state === "ended" || p.state === "died") retained.delete(p.unit);
      if (json) console.log(JSON.stringify(p)); else console.log(line(p, Date.now()));
    }
    for (const unit of [...retained.keys()]) if (!seen.has(unit)) retained.delete(unit);
  };
  await show();
  while (watch) { await pause(interval * 1000); await show(); }
  return 0;
}
