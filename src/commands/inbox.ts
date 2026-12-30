/**
 * orq inbox — reads and acknowledges the durable conductor inbox (src/inbox.ts): the replay path for a conductor
 * with no herdr pane to be typed into, and a restart's catch-up. A caller without an identity has no events of its own:
 * it is refused, except for `--any` (read-only) and `ack <id>` of an event addressed to nobody.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectedAt } from "../ci.js";
import { IDENTITY_HELP } from "../conductor-id.js";
import { getPath, loadConfig } from "../config.js";
import { allEvents, type Event, effectiveOwner, hasState, isSuperseded, listUnacked, readEvent, setState, stateOf } from "../inbox.js";
import { startCollectCi, WAIT_CI_TTL } from "./board.js";
import { conductorIdentity, renewConductor } from "./claim.js";

export const USAGE = `orq inbox [--json] [--peek] [--issue <ID>] [-w <workspace>]   the caller's events not yet acked, oldest first (marks them consumed; --peek doesn't)
orq inbox --any [--json] [--issue <ID>] [-w <workspace>]   unacked events for any conductor in the selected workspace(s), newest first (read-only)
orq inbox --wait [--timeout <s>] [--peek] [--issue <ID>] [-w <workspace>] [--json]   block for the next unconsumed event (exit 124 = timeout, as orq wait)
orq inbox ack <id>... | --issue <ID> [-w <workspace>] | --all   acknowledge events (an id acks the caller's event even if not yet consumed; --issue/--all only touch CONSUMED or DELIVERED ones)`;

function noIdentity(): number {
  console.error(`orq inbox: this session has no conductor identity, so no event is addressed to it. ${IDENTITY_HELP}
To only look at every conductor's events: orq inbox --any`);
  return 2;
}

function show(evs: (Event & { state: string })[], json: boolean, any = false): void {
  if (json) { console.log(JSON.stringify(evs)); return; }
  if (!evs.length) { console.log("no events"); return; }
  for (const e of evs) console.log(`${new Date(e.at).toISOString()} ${e.id} ${e.state}${e.issue ? ` issue=${e.issue}` : ""}${any ? ` owner=${e.owner || "(nobody)"}` : ""} ${e.line}`);
}

/** `me`'s events, optionally narrowed by issue and/or workspace — the same set the plain listing shows (no
 *  workspace is required: an issue ID alone is enough unless two workspaces happen to share one). */
function matching(me: string, issue: string | undefined, ws: string | undefined): Event[] {
  return allEvents().filter((e) => effectiveOwner(e) === me && (!issue || e.issue === issue) && (!ws || e.ws === ws) && !isSuperseded(e));
}

/** The value that follows a flag expecting one: missing (end of argv) or itself another flag (starts with "-",
 *  which also rejects a negative number) is not a value — `--issue --all`, `-w --json`, a bare trailing
 *  `--timeout` must all be usage errors, never one flag silently eating another's name. */
function flagValue(argv: string[], i: number): string | undefined {
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith("-") ? v : undefined;
}

async function ack(argv: string[]): Promise<number> {
  let issue: string | undefined, ws: string | undefined, all = false;
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--issue") { const v = flagValue(argv, i); if (v === undefined) { console.error(USAGE); return 2; } issue = v; i++; }
    else if (a === "--all") all = true;
    else if (a === "-w") { const v = flagValue(argv, i); if (v === undefined) { console.error(USAGE); return 2; } ws = resolve(v); i++; }
    else if (!a.startsWith("-")) ids.push(a); else { console.error(USAGE); return 2; }
  }
  if (!ids.length && issue === undefined && !all) { console.error(USAGE); return 2; }
  const { me } = conductorIdentity();
  if (ids.length) {
    for (const id of ids) {
      const e = readEvent(id);
      if (!e) { console.error(`${id}: no such event`); return 1; }
      const owner = effectiveOwner(e);
      if (owner && owner !== me) { console.error(`${id}: owned by ${owner}, not ${me || "this session (no conductor identity)"}`); return 1; }
      setState(id, "acked");
    }
    console.log(`acked: ${ids.join(" ")}`);
    return 0;
  }
  if (!me) return noIdentity();
  // CONSUMED (a reader printed it) or DELIVERED (herdr typed it into the pane, handed over without ever going
  // through a reader): never a merely pending event. Matches ackIssue's implicit ack (src/inbox.ts).
  const evs = matching(me, issue, ws).filter((e) => (hasState(e.id, "consumed") || hasState(e.id, "delivered")) && !hasState(e.id, "acked"));
  for (const e of evs) setState(e.id, "acked");
  console.log(`acked ${evs.length} event(s)`);
  return 0;
}

/** `-w`, else the configured workspace, else the cwd — only when it actually has `.orquestra/` (the same scope
 *  `orq board` uses for CI collection). Undefined when none of those qualifies: `orq inbox --wait` then starts no
 *  collector, and the wait loop itself still never calls `gh`. */
function ciWorkspace(ws: string | undefined): string | undefined {
  const w = ws ?? resolve((getPath(loadConfig().cfg, "_workspace") as string | null) ?? process.cwd());
  return existsSync(join(w, ".orquestra")) ? w : undefined;
}

export async function inbox(argv: string[]): Promise<number> {
  if (argv[0] === "ack") return ack(argv.slice(1));
  let json = false, peek = false, wait = false, any = false, timeout = 0, issue: string | undefined, ws: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true; else if (a === "--peek") peek = true; else if (a === "--wait") wait = true; else if (a === "--any") any = true;
    else if (a === "--timeout") { const v = flagValue(argv, i); if (v === undefined) { console.error(USAGE); return 2; } timeout = Number(v); i++; }
    else if (a === "--issue") { const v = flagValue(argv, i); if (v === undefined) { console.error(USAGE); return 2; } issue = v; i++; }
    else if (a === "-w") { const v = flagValue(argv, i); if (v === undefined) { console.error(USAGE); return 2; } ws = resolve(v); i++; }
    else { console.error(USAGE); return 2; }
  }
  if (any && (wait || timeout !== 0)) { console.error(USAGE); return 2; }
  if (!(timeout >= 0)) { console.error(USAGE); return 2; } // also rejects NaN (non-numeric) and negative
  if (any) {
    const workspaces = ws ? [ws] : [resolve((getPath(loadConfig().cfg, "_workspace") as string | null) ?? process.cwd())];
    show(listUnacked(workspaces, issue), json, true);
    return 0;
  }
  const { me } = conductorIdentity();
  if (!me) return noIdentity();
  const renewWs = ws ?? resolve((getPath(loadConfig().cfg, "_workspace") as string | null) ?? process.cwd());
  renewConductor(renewWs);
  const mine = (unconsumedOnly: boolean) => matching(me, issue, ws)
    .filter((e) => !hasState(e.id, "acked") && (!unconsumedOnly || !hasState(e.id, "consumed")))
    .sort((a, b) => a.at - b.at)
    .map((e) => ({ ...e, state: stateOf(e.id) }));
  if (!wait) {
    const evs = mine(false);
    show(evs, json);
    if (!peek) for (const e of evs) setState(e.id, "consumed");
    return 0;
  }
  // CI without a board: a stale workspace starts the same detached collector `orq board` uses (shared code, same
  // duplicate-collector guard), re-checked a few times a second while waiting rather than once up front — a CI
  // change can land well into a long wait. WAIT_CI_TTL (60s), not the board's QTTL (5min): someone is actively
  // waiting here, so the board's redraw-friendly window would answer too late. This call never blocks on `gh`
  // itself; it only maybe starts a process that does.
  const ciWs = ciWorkspace(ws);
  let lastCiCheck = 0;
  const maybeCollectCi = () => {
    if (!ciWs) return;
    const now = Date.now();
    if (now - lastCiCheck < 2000) return; // cheap: at most every couple seconds, not every poll tick
    lastCiCheck = now;
    const at = collectedAt(ciWs);
    if (at === undefined || now - at > WAIT_CI_TTL) startCollectCi([ciWs]);
  };
  const end = timeout > 0 ? Date.now() + timeout * 1000 : Infinity;
  for (;;) {
    renewConductor(renewWs);
    maybeCollectCi();
    const evs = mine(true);
    if (evs.length) {
      // A `progress` event (src/progress.ts: quiet/blocked/every) is a heads-up, not a completion, but a
      // one-shot `--wait` still returns once it has shown something: a caller waiting on this call's exit is
      // only ever woken when it returns.
      show(evs, json);
      if (!peek) for (const e of evs) setState(e.id, "consumed");
      return 0;
    }
    if (Date.now() > end) { console.log("no events"); return 124; }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
