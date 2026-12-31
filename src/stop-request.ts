/** The request `orq agent stop` leaves beside a run's files (`<prefix>.stop`). It names the run's unit, so one left over
 *  from an earlier run on the same prefix never stops a later one. The runner (src/commands/agent.ts) acts on it. */
import { readFileSync, rmSync } from "node:fs";
import { writeAtomic } from "./fsutil.js";
import { doneStatus } from "./process.js";

const file = (prefix: string): string => `${prefix}.stop`;

export function requestStop(prefix: string, unit: string): void {
  writeAtomic(file(prefix), JSON.stringify({ unit, at: new Date().toISOString() }));
}

export function stopRequested(prefix: string, unit: string): boolean {
  try { return (JSON.parse(readFileSync(file(prefix), "utf8")) as { unit?: unknown }).unit === unit; } catch { return false; }
}

/** Removes the run's own request; another run's stays. */
export function clearStop(prefix: string, unit: string): void {
  if (stopRequested(prefix, unit)) rmSync(file(prefix), { force: true });
}

/** The `.done` of a run that really ended; undefined while there is none or only a tentative (`unconfirmed`) one. */
export function finalDone(prefix: string): string | undefined {
  try {
    const done = readFileSync(`${prefix}.done`, "utf8").trim(), st = doneStatus(done);
    return st && st !== "unconfirmed" ? done : undefined;
  } catch { return undefined; }
}

/** A run stopped on request: neither a failure nor a success of its agent. */
export const stoppedOnRequest = (done: string): boolean => /^status=fail\b/.test(done) && /\sreason=stopped(?:\s|$)/.test(done);
