/** CPU-idle bookkeeping shared by the board (src/commands/board.ts) and the agent runner (src/commands/agent.ts),
 *  so the runner can track its own idle baseline without importing the board. */
import { readFileSync } from "node:fs";
import { treePids, type ProcTable } from "./process.js";

export const ACTIVE_TICKS = 200; // 2s of CPU (100 ticks/s) since the baseline counts as work
export const IDLE_MIN = 30;
export type CpuBase = Record<string, { ticks: number; at: number }>;

/** A runner's own idle baseline for the agent child it spawned, carried in its state file (`cpuBase`). `pid` ties
 *  it to that child, so a board never mistakes it for a baseline of some other child on the same prefix. */
export interface RunnerCpuBase { pid: number; ticks: number; at: number }

/** utime+stime, in clock ticks, summed over `pids` (Linux; undefined elsewhere, or when none of them were readable). */
export function cpuTicks(pids: number[]): number | undefined {
  if (process.platform !== "linux") return undefined;
  let sum: number | undefined;
  for (const p of pids) {
    let raw = "";
    try { raw = readFileSync(`/proc/${p}/stat`, "utf8"); } catch { continue; }
    // comm (field 2) may hold spaces and parens: fields resume after the last ")"; state is field 3, utime/stime 14/15.
    const f = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    const t = Number(f[11]) + Number(f[12]);
    if (!Number.isNaN(t)) sum = (sum ?? 0) + t;
  }
  return sum;
}

/** Total CPU ticks of `root` and its descendants: /proc on Linux, the process table's own reading on macOS/Windows
 *  (src/process.ts). undefined when it can't be read at all — `root` missing from the table, or any process still
 *  present in the table with its own reading unreadable (a protected process on Windows) — never 0: treating an
 *  unreadable, still-working descendant as 0 would understate the tree and read as a false idle. A pid that is no
 *  longer in the table at all has simply ended and does contribute 0, same as for memory. */
export function treeCpuTicks(root: number, table: ProcTable, platform: NodeJS.Platform = process.platform): number | undefined {
  const r = table.get(root);
  if (!r) return undefined; // a failed/empty table: treePids would still answer [root] alone, understating the tree
  if (platform === "linux") return cpuTicks(treePids(root, table));
  if (r[2] === undefined) return undefined;
  let sum = 0;
  for (const p of treePids(root, table)) {
    const entry = table.get(p);
    if (!entry) continue; // the process has already ended: nothing more to add
    if (entry[2] === undefined) return undefined; // still in the table, but its own CPU is unreadable
    sum += entry[2];
  }
  return sum;
}

/** Seconds `unit` has been idle (no real CPU work since its baseline), or 0 while it is not; updates `base` in place.
 *  A small drop in `ticks` (a short-lived subprocess ending) is not a new tree; only a drop of ACTIVE_TICKS or more,
 *  same as a rise, resets the baseline. */
export function idleFor(base: CpuBase, unit: string, ticks: number, now: number, idleMin = IDLE_MIN): number {
  const b = base[unit];
  if (!b || Math.abs(ticks - b.ticks) >= ACTIVE_TICKS) { base[unit] = { ticks, at: now }; return 0; }
  return now - b.at >= idleMin * 60_000 ? Math.round((now - b.at) / 1000) : 0;
}
