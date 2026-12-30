// orq wait — Notifier for any conductor: block until children started by `orq agent` (or orq verify/baseline) write
// <prefix>.done, then print one line each: "[ORQ AGENT DONE] <title> status=ok rc=0 ... answer: <file>".
// Exit 0 = all ok, 1 = some failed (or its runner died without .done), 124 = timeout. With --any, returns at the first.
// A tentative .done (status=unconfirmed: a -T turn whose hook didn't fire) is held while its runner lives: the hook may
// still fire and write the final one.
// Claude Code: run it as a background task; it wakes the conductor when it exits.
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { eventId, pendingProgressEventsByPrefix, persistDone, readEvent, setState } from "../inbox.js";
import { alive } from "../lock.js";
import { ackPrefix, isLoud } from "../notice.js";
import { workspaceOfPrefix } from "../paths.js";
import { doneStatus, readableDeniedField } from "../process.js";
import { renewConductor } from "./claim.js";

export const USAGE = "orq wait [--any] [--timeout <s>] [--answer] <prefix>...   block until child agents finish (exit 1 = one failed)";

const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return undefined; } };

const runnerAlive = (prefix: string) => { const pid = Number(read(`${prefix}.pid`)); return Boolean(pid) && alive(pid); };

/** A tentative .done whose agent is still open: not finished yet. `reason=subagents` (the bound on how long a turn
 *  may wait on a background subagent) is the one unconfirmed status that is not held: its wait was already bounded
 *  by the runner, so it is reported right away (exit 1, not held) — `reason=no-hook` still is. */
export const tentative = (prefix: string) => {
  const done = read(`${prefix}.done`) ?? "";
  return doneStatus(done) === "unconfirmed" && !/\breason=subagents\b/.test(done) && runnerAlive(prefix);
};

/** The harness-neutral "[ORQ AGENT DONE] ..." line for a run's `.done` content: what `orq wait` prints, and the
 *  same text `orq agent`/`orq verify`/`orq baseline` persist as their inbox event's `line` (src/inbox.ts) — so a
 *  conductor with no herdr sees the same message `orq wait` would have printed. */
export function formatDoneLine(title: string, done: string, answer: string): string {
  if (doneStatus(done) === "killed") done = done.replace(/\bstatus=\S+/, "status=killed"); // legacy "status=ok rc=137"
  return `[ORQ AGENT DONE] ${title} ${readableDeniedField(done)} answer: ${answer}`;
}

/** Where a run's answer lives: `.out.md` (orq agent) or `.txt` (orq verify); falls back to the prefix itself
 *  (orq baseline, whose "prefix" is already the output file). */
export const answerPath = (prefix: string): string => [`${prefix}.out.md`, `${prefix}.txt`].find(existsSync) ?? prefix;

interface JobRecord { owner?: string; token?: string; prefix?: string; out?: string }

/** The absolute prefix a run was launched with, which its inbox event id hashes: `prefix` in an agent's job.json, `out`
 *  in a verify/baseline one. What was typed on the command line may be relative. */
const launchPrefix = (job: JobRecord, typed: string): string => job.prefix || job.out || resolve(typed);

/** A runner that died without writing `.done` persists no event itself: `orq wait`, the first to notice, persists
 *  the synthesized "status=died" line with the same deterministic id a normal end would have used. */
function persistDied(prefix: string, title: string, line: string, answer: string): void {
  let job: JobRecord = {};
  try { job = JSON.parse(read(`${prefix}.job.json`) ?? "{}"); } catch { /* no job.json: nothing deterministic to persist */ }
  persistDone({ prefix: launchPrefix(job, prefix), owner: job.owner, token: job.token, title }, "died", line, isLoud(line), answer);
}

/** Finished? → its summary line and whether it went well. */
export function doneLine(prefix: string): { line: string; ok: boolean; done: string } | undefined {
  let done = read(`${prefix}.done`)?.trim();
  let died = false;
  if (done === undefined) {
    const pid = Number(read(`${prefix}.pid`));
    if (!pid || alive(pid) || existsSync(`${prefix}.done`)) return undefined;
    done = `status=died ${"(the runner exited without writing .done)"}`;
    died = true;
  } else if (tentative(prefix)) return undefined;
  let title = basename(prefix);
  try { title = JSON.parse(read(`${prefix}.job.json`) ?? "").title || title; } catch { /* verify/baseline: no job */ }
  const answer = answerPath(prefix), line = formatDoneLine(title, done, answer);
  if (died) persistDied(prefix, title, line, answer);
  return { line, ok: doneStatus(done) === "ok", done };
}

/** Marks the inbox event of a just-printed run as consumed (not acked — `ackPrefix` still covers the board's own
 *  separate failure log). A run with no `.job.json` token (not launched through orq) has no event to mark,
 *  and a marker is never created for an event that doesn't exist. */
function markConsumed(prefix: string, done: string): void {
  try {
    const job = JSON.parse(read(`${prefix}.job.json`) ?? "{}") as JobRecord;
    if (!job.token) return;
    const id = eventId("done", launchPrefix(job, prefix), job.token, doneStatus(done) ?? "");
    if (readEvent(id)) setState(id, "consumed");
  } catch { /* best effort */ }
}

function resolvedPrefix(p: string): string {
  let job: JobRecord = {};
  try { job = JSON.parse(read(`${p}.job.json`) ?? "{}"); } catch { /* no job.json */ }
  return launchPrefix(job, p);
}

/** Prints and consumes `pending`'s progress (quiet/blocked/every) events, one inbox read for the whole pass —
 *  never a completion, just a heads-up printed inline while `orq wait` keeps waiting. Returns whether anything
 *  was printed, so `--any` knows to stop waiting and let its caller see the notice (it only wakes on exit). */
function printProgress(pending: readonly string[]): boolean {
  const byPrefix = pendingProgressEventsByPrefix(pending.map(resolvedPrefix));
  let printed = false;
  for (const p of pending) for (const e of byPrefix.get(resolvedPrefix(p)) ?? []) {
    console.log(e.line); setState(e.id, "consumed"); printed = true;
  }
  return printed;
}

export async function wait(argv: string[]): Promise<number> {
  let any = false, timeout = 0, answer = false;
  const pending: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--any") any = true; else if (a === "--answer") answer = true;
    else if (a === "--timeout") timeout = Number(argv[++i]);
    else if (!a.startsWith("-")) pending.push(a.replace(/\.(done|out\.md)$/, ""));
    else { console.error(USAGE); return 2; }
  }
  if (!pending.length || Number.isNaN(timeout)) { console.error(USAGE); return 2; }
  const end = timeout > 0 ? Date.now() + timeout * 1000 : Infinity;
  // A long wait represents an active conductor even while it never calls claim/agent again: renew (best effort,
  // throttled to once a minute inside renewConductor) for every workspace among the prefixes it's waiting on.
  const renew = () => { for (const ws of new Set(pending.map(workspaceOfPrefix).filter((w): w is string => !!w))) renewConductor(ws); };
  renew();
  let failed = false;
  for (;;) {
    renew();
    const printedProgress = printProgress(pending);
    for (const p of [...pending]) {
      const d = doneLine(p);
      if (!d) continue;
      pending.splice(pending.indexOf(p), 1);
      console.log(d.line);
      ackPrefix(p); // the conductor has the result in hand: this issue's failure notice is acknowledged
      markConsumed(p, d.done);
      if (answer) { const t = read(`${p}.out.md`); if (t) console.log(t.trimEnd()); }
      failed ||= !d.ok;
      if (any) return d.ok ? 0 : 1;
    }
    if (!pending.length) return failed ? 1 : 0;
    // `--any` printed a notice this pass with nothing finishing: a caller waiting in the background is only woken
    // when this process exits, so surface it now instead of going quiet again for up to another full poll.
    if (Date.now() > end || (any && printedProgress)) {
      const t = pending.filter(tentative), note = t.length
        ? ` (no end-of-turn hook yet, screen quiet; tentative answer in <prefix>.out.md: ${t.join(" ")})`
        : "";
      console.log(`still running: ${pending.join(" ")}${note}`);
      return 124;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
