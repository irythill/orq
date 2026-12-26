/**
 * The durable conductor inbox: immutable completion events of `orq agent` / `orq verify` / `orq baseline`,
 * addressed to a conductor identity (claim.ts's `conductorIdentity().me`) and replayable after a restart.
 *   <stateDir()>/inbox/<id>.json            one event, created exclusively (fsutil.createExclusive): never rewritten
 *   <stateDir()>/inbox/<id>.delivered        the transport (herdr) accepted the line
 *   <stateDir()>/inbox/<id>.consumed         a reader printed it (`orq wait`, `orq inbox`)
 *   <stateDir()>/inbox/<id>.acked            the conductor acted on it
 *   <stateDir()>/inbox/<id>.superseded       a later event of the same run exists (hides a tentative `unconfirmed`)
 * No global lock: every write is its own exclusive file, so concurrent writers of the same event produce one and
 * concurrent writers of different events lose none. No herdr call is made from here — only file reads.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createExclusive } from "./fsutil.js";
// From paths.ts, a leaf module, not notice.ts (which re-exports the same two): notice.ts's own notify()/noticeCmd
// need to mark an inbox event delivered, so inbox.ts must not import anything back from notice.ts.
import { handoffFile, issueOf, stateDir, workspaceOfPrefix } from "./paths.js";

export type Kind = "done";
export type State = "delivered" | "consumed" | "acked";

export interface Event {
  id: string; at: number; kind: Kind; owner: string; ws?: string; issue?: string; title: string; status: string;
  loud: boolean; line: string; prefix: string; answer?: string;
}

const dir = () => join(stateDir(), "inbox");
const eventFile = (id: string) => join(dir(), `${id}.json`);
const markerFile = (id: string, s: State | "superseded") => join(dir(), `${id}.${s}`);

/** Deterministic id: the same run (prefix + token) ending with the same status writes the same event twice (a
 *  no-op); a fresh run (new token, from a relaunch or a `-R` continuation) or a different status is always new. */
export function eventId(kind: Kind, prefix: string, token: string, status: string): string {
  return createHash("sha256").update(`${kind}\n${prefix}\n${token}\n${status}`).digest("hex").slice(0, 24);
}

/** Persists a run's outcome, before `.done` is written and before any transport. Idempotent: a retry with the
 *  same prefix/token/status returns the event already on disk instead of writing again. When `status` is not
 *  `unconfirmed`, also marks that run's earlier tentative `unconfirmed` event (if any) superseded, so it drops out
 *  of listings. */
export function writeEvent(e: Omit<Event, "id" | "at"> & { token: string }): Event {
  const { token, ...rest } = e;
  const id = eventId(e.kind, e.prefix, token, e.status);
  const file = eventFile(id);
  createExclusive(file, JSON.stringify({ id, at: Date.now(), ...rest }));
  if (e.status !== "unconfirmed") {
    const tentativeId = eventId(e.kind, e.prefix, token, "unconfirmed");
    if (tentativeId !== id && existsSync(eventFile(tentativeId))) createExclusive(markerFile(tentativeId, "superseded"), "");
  }
  return JSON.parse(readFileSync(file, "utf8")) as Event;
}

export function readEvent(id: string): Event | undefined {
  try { return JSON.parse(readFileSync(eventFile(id), "utf8")) as Event; } catch { return undefined; }
}

/** Every persisted event, whatever its state; a file still being written by a racing writer is skipped this round. */
export function allEvents(): Event[] {
  let files: string[];
  try { files = readdirSync(dir()).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: Event[] = [];
  for (const f of files) { try { out.push(JSON.parse(readFileSync(join(dir(), f), "utf8")) as Event); } catch { /* racing writer */ } }
  return out;
}

export const hasState = (id: string, s: State | "superseded"): boolean => existsSync(markerFile(id, s));
/** Marks `id` as being in state `s`; a repeat (the same reader twice, or two readers racing) is a harmless no-op. */
export const setState = (id: string, s: State): boolean => createExclusive(markerFile(id, s), "");

/** A tentative `unconfirmed` event superseded by its run's final outcome: hidden from listing and waiting. */
export const isSuperseded = (e: Event): boolean => e.status === "unconfirmed" && hasState(e.id, "superseded");

/** Follows `orq handoff` redirects from `pane` to the furthest hop recorded (handoffFile chain), without side
 *  effects: no liveness check, no herdr call — reading the inbox must never need herdr or mutate a redirect file
 *  another process (`currentPane()`) might be cleaning up concurrently. */
function followHandoff(pane: string): string {
  const seen = new Set<string>();
  while (pane && !seen.has(pane) && existsSync(handoffFile(pane))) {
    seen.add(pane);
    let next: string;
    try { next = readFileSync(handoffFile(pane), "utf8").trim(); } catch { break; }
    if (!next || next === pane) break;
    pane = next;
  }
  return pane;
}

const OWNER_PANE = /(?:^|\s)pane=(\S+)/;

/** The claim owner recorded for `issue` in workspace `ws` (the `pane=` field of `.orquestra/<issue>/owner`). */
function claimOwner(ws: string, issue: string): string | undefined {
  try { return OWNER_PANE.exec(readFileSync(join(ws, ".orquestra", issue, "owner"), "utf8"))?.[1]; } catch { return undefined; }
}

/** The identity an event is currently addressed to: the issue's current claim owner when there is one (so a claim
 *  takeover or `orq handoff` retargets pending events at once), else the identity recorded when the run was
 *  launched — both followed through handoff redirects. */
export function effectiveOwner(e: Event): string {
  const claimed = e.ws && e.issue ? claimOwner(e.ws, e.issue) : undefined;
  return followHandoff(claimed ?? e.owner);
}

/** `me`'s events, oldest first, excluding superseded tentative ones. */
export function eventsFor(me: string, issue?: string): Event[] {
  return allEvents().filter((e) => effectiveOwner(e) === me && (!issue || e.issue === issue) && !isSuperseded(e))
    .sort((a, b) => a.at - b.at);
}

/** Acks `me`'s CONSUMED events of `issue` in workspace `ws` (never unconsumed ones): the implicit ack when
 *  `orq agent`/`orq verify` start on that issue again, or `orq claim -r` releases it. Returns how many. */
export function ackIssue(ws: string, issue: string, me: string): number {
  const evs = allEvents().filter((e) => e.ws === ws && e.issue === issue && effectiveOwner(e) === me
    && hasState(e.id, "consumed") && !hasState(e.id, "acked"));
  for (const e of evs) setState(e.id, "acked");
  return evs.length;
}

/** Acks every one of `me`'s CONSUMED events (`orq inbox ack --all`). Returns how many. */
export function ackAll(me: string): number {
  const evs = allEvents().filter((e) => effectiveOwner(e) === me && hasState(e.id, "consumed") && !hasState(e.id, "acked"));
  for (const e of evs) setState(e.id, "acked");
  return evs.length;
}

/** Persists one run's `done` outcome, addressed by its workspace and issue (both inferred from `prefix`, the same
 *  way `<ws>/.orquestra/<issue>/...` is built everywhere else). `line` is the harness-neutral `[ORQ AGENT DONE] ...`
 *  form (`formatDoneLine` in src/commands/wait.ts), not the herdr-specific notice text; `loud` is notice.ts's own
 *  `isLoud(line)` — computed by the caller, so this module never needs to import notice.ts back. Called before
 *  `.done` is written and before any transport (so `orq wait`/`orq inbox` see it even without herdr); never
 *  throws — a failure is reported on stderr, but `.done` is always written regardless. Returns the event's id (for
 *  `notify()` to mark delivered on success), or undefined when nothing was persisted. */
export function persistDone(job: { prefix: string; owner?: string; token?: string; title: string }, status: string,
  line: string, loud: boolean, answer = `${job.prefix}.out.md`): string | undefined {
  if (!job.token) return undefined; // not launched through orq (e.g. `-x`/`--here`): nothing to persist
  try {
    const ws = workspaceOfPrefix(job.prefix), issue = ws ? issueOf(job.prefix.replace(/\\/g, "/")) : undefined;
    return writeEvent({ kind: "done", owner: job.owner ?? "", ws, issue, title: job.title, status, loud, line, prefix: job.prefix, answer, token: job.token }).id;
  } catch (e) { console.error(`orq: could not persist the inbox event for ${job.prefix}: ${(e as Error).message}`); return undefined; }
}
