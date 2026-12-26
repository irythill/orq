/**
 * orq inbox — reads and acknowledges the durable conductor inbox (src/inbox.ts): the replay path for a conductor
 * that only has `ORQ_CONDUCTOR_ID` set (no herdr pane to be typed into), and a restart's catch-up.
 */
import { resolve } from "node:path";
import { allEvents, type Event, effectiveOwner, hasState, isSuperseded, readEvent, setState } from "../inbox.js";
import { conductorIdentity } from "./claim.js";

export const USAGE = `orq inbox [--json] [--peek] [--issue <ID>] [-w <workspace>]   the caller's events not yet acked, oldest first (marks them consumed; --peek doesn't)
orq inbox --wait [--timeout <s>] [--peek] [--issue <ID>] [-w <workspace>] [--json]   block for the next unconsumed event (exit 124 = timeout, as orq wait)
orq inbox ack <id>... | --issue <ID> [-w <workspace>] | --all   acknowledge events (an id acks the caller's event even if not yet consumed; --issue/--all only touch CONSUMED ones)`;

type Listed = Event & { state: "pending" | "delivered" | "consumed" | "acked" };

function stateOf(id: string): Listed["state"] {
  if (hasState(id, "acked")) return "acked";
  if (hasState(id, "consumed")) return "consumed";
  if (hasState(id, "delivered")) return "delivered";
  return "pending";
}

function show(evs: Listed[], json: boolean): void {
  if (json) { console.log(JSON.stringify(evs)); return; }
  if (!evs.length) { console.log("no events"); return; }
  for (const e of evs) console.log(`${new Date(e.at).toISOString()} ${e.id} ${e.state}${e.issue ? ` issue=${e.issue}` : ""} ${e.line}`);
}

/** `me`'s events, optionally narrowed by issue and/or workspace — the same set the plain listing shows (no
 *  workspace is required: an issue ID alone is enough unless two workspaces happen to share one). */
function matching(me: string, issue: string | undefined, ws: string | undefined): Event[] {
  return allEvents().filter((e) => effectiveOwner(e) === me && (!issue || e.issue === issue) && (!ws || e.ws === ws) && !isSuperseded(e));
}

async function ack(argv: string[]): Promise<number> {
  let issue: string | undefined, ws: string | undefined, all = false;
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--issue") issue = argv[++i]; else if (a === "--all") all = true; else if (a === "-w") ws = resolve(argv[++i]);
    else if (!a.startsWith("-")) ids.push(a); else { console.error(USAGE); return 2; }
  }
  if (!ids.length && issue === undefined && !all) { console.error(USAGE); return 2; }
  const { me } = conductorIdentity();
  if (ids.length) {
    for (const id of ids) {
      const e = readEvent(id);
      if (!e) { console.error(`${id}: no such event`); return 1; }
      const owner = effectiveOwner(e);
      if (owner !== me) { console.error(`${id}: owned by ${owner || "(nobody)"}, not ${me}`); return 1; }
      setState(id, "acked");
    }
    console.log(`acked: ${ids.join(" ")}`);
    return 0;
  }
  const evs = matching(me, issue, ws).filter((e) => hasState(e.id, "consumed") && !hasState(e.id, "acked"));
  for (const e of evs) setState(e.id, "acked");
  console.log(`acked ${evs.length} event(s)`);
  return 0;
}

export async function inbox(argv: string[]): Promise<number> {
  if (argv[0] === "ack") return ack(argv.slice(1));
  let json = false, peek = false, wait = false, timeout = 0, issue: string | undefined, ws: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true; else if (a === "--peek") peek = true; else if (a === "--wait") wait = true;
    else if (a === "--timeout") timeout = Number(argv[++i]); else if (a === "--issue") issue = argv[++i];
    else if (a === "-w") ws = resolve(argv[++i]);
    else { console.error(USAGE); return 2; }
  }
  if (Number.isNaN(timeout)) { console.error(USAGE); return 2; }
  const { me } = conductorIdentity();
  const mine = (unconsumedOnly: boolean) => matching(me, issue, ws)
    .filter((e) => !hasState(e.id, "acked") && (!unconsumedOnly || !hasState(e.id, "consumed")))
    .sort((a, b) => a.at - b.at)
    .map((e): Listed => ({ ...e, state: stateOf(e.id) }));
  if (!wait) {
    const evs = mine(false);
    show(evs, json);
    if (!peek) for (const e of evs) setState(e.id, "consumed");
    return 0;
  }
  const end = timeout > 0 ? Date.now() + timeout * 1000 : Infinity;
  for (;;) {
    const evs = mine(true);
    if (evs.length) {
      show(evs, json);
      if (!peek) for (const e of evs) setState(e.id, "consumed");
      return 0;
    }
    if (Date.now() > end) { console.log("no events"); return 124; }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
