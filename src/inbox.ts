/**
 * The durable conductor inbox: immutable events of `orq agent`/`orq verify`/`orq baseline` (kind `done`), and of CI
 * transitions and bot reviews on a claimed issue's PR (kind `ci`/`review`, from src/ci.ts's `collectCi`), addressed
 * to a conductor identity (claim.ts's `conductorIdentity().me`) and replayable after a restart.
 *   <stateDir()>/inbox/<id>.json            one event, created exclusively (fsutil.createExclusive): never rewritten
 *   <stateDir()>/inbox/<id>.delivered        the transport (herdr) accepted the line
 *   <stateDir()>/inbox/<id>.consumed         a reader printed it (`orq wait`, `orq inbox`)
 *   <stateDir()>/inbox/<id>.acked            the conductor acted on it
 *   <stateDir()>/inbox/<id>.superseded       a later event of the same run exists (hides a tentative `unconfirmed`)
 * An event of a run launched without an identity has owner "": it goes to the issue's claim owner if there is one, else to
 * nobody. No reader consumes it as its own; `orq wait` on the run, `orq inbox --any` and `orq inbox ack <id>` reach it.
 * No global lock: every write is its own exclusive file, so concurrent writers of the same event produce one and
 * concurrent writers of different events lose none. No herdr call is made from here — only file reads.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createExclusive, writeAtomic } from "./fsutil.js";
// From paths.ts, a leaf module, not notice.ts (which re-exports the same two): notice.ts's own notify()/noticeCmd
// need to mark an inbox event delivered, so inbox.ts must not import anything back from notice.ts.
import { handoffFile, issueOf, stateDir, workspaceOfPrefix } from "./paths.js";

export type Kind = "done" | "ci" | "review" | "progress";
export type State = "delivered" | "consumed" | "acked";
export type ListingState = "pending" | "delivered" | "consumed" | "acked";
export type Listed = Event & { state: ListingState };

export interface Event {
  id: string; at: number; kind: Kind; owner: string; ws?: string; issue?: string; title: string; status: string;
  loud: boolean; line: string; prefix?: string; answer?: string;
  /** CI/review only (src/ci.ts): the worktree's repo, branch, open PR number and head SHA. */
  repo?: string; branch?: string; pr?: number; sha?: string;
  /** Progress only: the run's notice counter, which orders notices written in the same millisecond. */
  seq?: number;
}

const dir = () => join(stateDir(), "inbox");
const eventFile = (id: string) => join(dir(), `${id}.json`);
const markerFile = (id: string, s: State | "superseded") => join(dir(), `${id}.${s}`);
const MARKERS: (State | "superseded")[] = ["delivered", "consumed", "acked", "superseded"];

/** Deterministic id: the same run (prefix + token) ending with the same status writes the same event twice (a
 *  no-op); a fresh run (new token, from a relaunch or a `-R` continuation) or a different status is always new. */
export function eventId(kind: Kind, prefix: string, token: string, status: string): string {
  return createHash("sha256").update(`${kind}\n${prefix}\n${token}\n${status}`).digest("hex").slice(0, 24);
}

/** Deterministic id for a CI/review event (src/ci.ts's `collectCi`): kind, the entry's workspace/issue/repo/branch,
 *  its state (`ci`) or the bot's login (`review`, carried in `status` the same way), the head sha, and `seq` — a
 *  per-entry transition counter `collectCi` keeps in its cache (`CiEntry.seq`) and increments with every news item,
 *  so a repeated transition on the same commit (failed → passed → failed again, a re-run) still gets a fresh id per
 *  occurrence, while a retried or concurrent collection of the very same transition reuses it. */
export function ciEventId(kind: "ci" | "review", ws: string, issue: string, repo: string, branch: string, status: string, sha: string, seq: number): string {
  return createHash("sha256").update(`${kind}\n${ws}\n${issue}\n${repo}\n${branch}\n${status}\n${sha}\n${seq}`).digest("hex").slice(0, 24);
}

/** Deterministic id for one progress (quiet/blocked/every — src/progress.ts) signal: unlike a run's single `done`,
 *  several of these can happen within the same run/token, so `seq` (a per-run counter the caller keeps) tells them
 *  apart; a retried persist of the same signal reuses the same seq and gets the event already on disk. */
export function progressEventId(prefix: string, token: string, seq: number): string {
  return createHash("sha256").update(`progress\n${prefix}\n${token}\n${seq}`).digest("hex").slice(0, 24);
}

function persistEvent(id: string, rest: Omit<Event, "id" | "at">): Event {
  const file = eventFile(id);
  createExclusive(file, JSON.stringify({ id, at: Date.now(), ...rest }));
  return JSON.parse(readFileSync(file, "utf8")) as Event;
}

/** Persists a run's outcome, before `.done` is written and before any transport. Idempotent: a retry with the
 *  same prefix/token/status returns the event already on disk instead of writing again. Handles both orderings of
 *  a run's tentative `unconfirmed` event (the missing-hook watch) racing its final one (the real hook, or `orq
 *  wait` synthesizing "died"): writing the final one marks an existing tentative one superseded (its id is
 *  deterministic: the same prefix/token with status `unconfirmed`), and — seen live, the watch firing minutes
 *  after the hook's own final write — writing the tentative one when a final one already exists marks the
 *  tentative one superseded right away instead of leaving it to look pending forever. The reverse check has no
 *  fixed status to compute an id from (any status but `unconfirmed` counts as final), so it finds the candidate
 *  by prefix and confirms it belongs to this exact run by recomputing its id from its own status. */
export function writeEvent(e: Omit<Event, "id" | "at"> & { token: string }): Event {
  const { token, ...rest } = e, prefix = e.prefix ?? "";
  const id = eventId(e.kind, prefix, token, e.status);
  const ev = persistEvent(id, rest);
  if (e.status !== "unconfirmed") {
    const tentativeId = eventId(e.kind, prefix, token, "unconfirmed");
    if (tentativeId !== id && existsSync(eventFile(tentativeId))) createExclusive(markerFile(tentativeId, "superseded"), "");
  } else if (prefix) {
    const final = allEvents().find((o) => o.kind === e.kind && o.prefix === prefix && o.status !== "unconfirmed"
      && eventId(o.kind, prefix, token, o.status) === o.id);
    if (final) createExclusive(markerFile(id, "superseded"), "");
  }
  return ev;
}

/** Marks a run's own tentative `unconfirmed` `done` event superseded directly, without a newer final write to
 *  compare against: the run went back to working (e.g. a claude turn clearing an earlier `.done` because a
 *  subagent is running again), so that tentative event is stale on its own. */
export function supersedeTentativeDone(prefix: string, token: string): void {
  const id = eventId("done", prefix, token, "unconfirmed");
  if (existsSync(eventFile(id))) createExclusive(markerFile(id, "superseded"), "");
}

/** Persists one CI/review news item (src/ci.ts's `collectCi`), under its own deterministic id (`ciEventId`).
 *  Idempotent the same way `writeEvent` is: a retry or a concurrent collector computing the same id gets the event
 *  already on disk instead of a duplicate. */
export function persistCiEvent(e: Omit<Event, "id" | "at" | "kind"> & { kind: "ci" | "review"; seq: number }): Event {
  const { seq, ...rest } = e;
  const id = ciEventId(e.kind, e.ws ?? "", e.issue ?? "", e.repo ?? "", e.branch ?? "", e.status, e.sha ?? "", seq);
  return persistEvent(id, rest);
}

export function readEvent(id: string): Event | undefined {
  try { return JSON.parse(readFileSync(eventFile(id), "utf8")) as Event; } catch { return undefined; }
}

// An event file is created exclusively and never rewritten (see the header comment), so once parsed its content
// can be cached forever — a caller polling the inbox once a second (`orq wait`, `orq inbox --wait`) re-reads and
// re-parses only files it hasn't successfully read yet, not the whole, ever-growing, directory every time.
const eventCache = new Map<string, Event>();

/** Every persisted event, whatever its state; a file still being written by a racing writer is skipped this round
 *  (and retried on the next call, uncached). */
export function allEvents(): Event[] {
  let files: string[];
  try { files = readdirSync(dir()).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: Event[] = [];
  for (const f of files) {
    const path = join(dir(), f); // the full path, not just the filename: different state dirs (tests) can reuse the same id
    const cached = eventCache.get(path);
    if (cached) { out.push(cached); continue; }
    try { const e = JSON.parse(readFileSync(path, "utf8")) as Event; eventCache.set(path, e); out.push(e); }
    catch { /* racing writer */ }
  }
  if (eventCache.size > files.length) { // events removed by `orq gc`
    const here = new Set(files.map((f) => join(dir(), f)));
    for (const path of eventCache.keys()) if (!here.has(path)) eventCache.delete(path);
  }
  return out;
}

export const hasState = (id: string, s: State | "superseded"): boolean => existsSync(markerFile(id, s));
/** Returns the most advanced durable reader state for an event. */
export function stateOf(id: string): ListingState {
  if (hasState(id, "acked")) return "acked";
  if (hasState(id, "consumed")) return "consumed";
  if (hasState(id, "delivered")) return "delivered";
  return "pending";
}
/** Marks `id` as being in state `s`; a repeat (the same reader twice, or two readers racing) is a harmless no-op. */
export const setState = (id: string, s: State): boolean => createExclusive(markerFile(id, s), "");

/** An event superseded by a later one of the same run (a tentative `unconfirmed` `done`, by its run's final
 *  outcome; a `progress` signal, by the run ending or starting its next turn — `supersedeProgress`, below):
 *  hidden from listing and waiting. */
export const isSuperseded = (e: Event): boolean => hasState(e.id, "superseded");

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

/** `me`'s events, oldest first, excluding superseded tentative ones. None without an identity. */
export function eventsFor(me: string, issue?: string): Event[] {
  if (!me) return [];
  return allEvents().filter((e) => effectiveOwner(e) === me && (!issue || e.issue === issue) && !isSuperseded(e))
    .sort((a, b) => a.at - b.at);
}

/** Unacked, non-superseded events in the requested workspaces, newest first, with their effective owner and state. */
export function listUnacked(wss: string[], issue?: string): Listed[] {
  return allEvents().filter((e) => !!e.ws && wss.includes(e.ws) && (!issue || e.issue === issue)
    && !hasState(e.id, "acked") && !isSuperseded(e))
    .map((e) => ({ ...e, owner: effectiveOwner(e), state: stateOf(e.id) }))
    .sort((a, b) => b.at - a.at);
}

/** Acks `me`'s events of `issue` in workspace `ws` that were CONSUMED (a reader printed them) or DELIVERED (the
 *  transport, herdr, typed them into the conductor's pane — handed over even though nothing in that flow ever calls
 *  `orq inbox`/`orq wait` to consume them; without this a herdr conductor would never ack anything). A merely
 *  pending event is never touched. The implicit ack when `orq agent`/`orq verify` start on that issue again, or
 *  `orq claim -r` releases it. Without an identity (`me` "") it acks none. Returns how many. */
export function ackIssue(ws: string, issue: string, me: string): number {
  if (!me) return 0;
  const evs = allEvents().filter((e) => e.ws === ws && e.issue === issue && effectiveOwner(e) === me
    && (hasState(e.id, "consumed") || hasState(e.id, "delivered")) && !hasState(e.id, "acked"));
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

/** Persists one progress (quiet/blocked/every) signal, addressed the same way `persistDone` is — `line` is the
 *  complete `[ORQ AGENT WARN] ...` text. Never loud (no popup, no red pane title) and never counted as a
 *  completion by `orq wait`/`orq inbox --wait`. `seq`: see `progressEventId`. */
export function persistProgress(job: { prefix: string; owner?: string; token?: string; title: string }, line: string, seq: number): string | undefined {
  if (!job.token) return undefined;
  try {
    const ws = workspaceOfPrefix(job.prefix), issue = ws ? issueOf(job.prefix.replace(/\\/g, "/")) : undefined;
    const id = progressEventId(job.prefix, job.token, seq);
    return persistEvent(id, { kind: "progress", owner: job.owner ?? "", ws, issue, title: job.title, status: "progress", loud: false, line, prefix: job.prefix, seq }).id;
  } catch (e) { console.error(`orq: could not persist the progress event for ${job.prefix}: ${(e as Error).message}`); return undefined; }
}

/** Each of `prefixes`' progress events still unconsumed and unacked, oldest first — one directory read for every
 *  prefix `orq wait` watches, not one per prefix per poll (src/commands/wait.ts). */
export function pendingProgressEventsByPrefix(prefixes: Iterable<string>): Map<string, Event[]> {
  const want = new Set(prefixes), out = new Map<string, Event[]>();
  for (const e of allEvents()) {
    if (e.kind !== "progress" || !e.prefix || !want.has(e.prefix) || isSuperseded(e) || hasState(e.id, "consumed") || hasState(e.id, "acked")) continue;
    const list = out.get(e.prefix); if (list) list.push(e); else out.set(e.prefix, [e]);
  }
  for (const list of out.values()) list.sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0));
  return out;
}

/** `prefix`'s progress events still unconsumed and unacked, oldest first — what `orq inbox --wait`'s single
 *  prefix needs (src/commands/wait.ts batches this across several with `pendingProgressEventsByPrefix` instead). */
export function pendingProgressEvents(prefix: string): Event[] {
  return pendingProgressEventsByPrefix([prefix]).get(prefix) ?? [];
}

/** Marks `prefix`'s progress events superseded: the run ended, or its next turn started, so none is left pending
 *  in the inbox, the board or the dashboard. Never throws; returns how many. */
export function supersedeProgress(prefix: string): number {
  const evs = allEvents().filter((e) => e.kind === "progress" && e.prefix === prefix && !isSuperseded(e));
  for (const e of evs) try { createExclusive(markerFile(e.id, "superseded"), ""); } catch { /* best effort */ }
  return evs.length;
}

/** Writes a run's final `.done`, then supersedes its progress events. The order matters: a runner that persists a
 *  notice at the same moment looks for `.done` right after, so one of the two always sees the other. */
export function writeDone(prefix: string, text: string): void {
  writeAtomic(`${prefix}.done`, text);
  supersedeProgress(prefix);
}

// --- gc (orq gc) ------------------------------------------------------------------------------------------------

/** `ws`'s events eligible for `orq gc`: acked or superseded, and older than `cutoff` (`at`, epoch ms). An unacked
 *  event, whatever its age, is never a candidate. */
export function gcCandidates(ws: string, cutoff: number): Event[] {
  return allEvents().filter((e) => e.ws === ws && e.at < cutoff && (hasState(e.id, "acked") || isSuperseded(e)));
}

/** Removes one event: the event file first, so an interrupted removal can never bring it back as a pending event
 *  (no file = invisible to `allEvents()`); its marker files only once that succeeded (or the file was already
 *  gone) — if removing the event file itself fails (Windows: a reader still has it open), the markers are left
 *  exactly as they were too, rather than making an acked event look pending again. Never throws; returns whether
 *  the event is gone. */
export function removeEvent(id: string): boolean {
  try { rmSync(eventFile(id), { force: true }); } catch { return false; }
  for (const s of MARKERS) try { rmSync(markerFile(id, s), { force: true }); } catch { /* best effort: harmless litter */ }
  return true;
}

// --- board / orq notice summaries ----------------------------------------------------------------------------

export interface OwnerSummary { owner: string; pending: number; delivered: number; consumed: number; newestFailure?: string }

/** Unacked events (whatever their state, superseded ones excluded) grouped by effective owner: how many are
 *  pending (neither delivered nor consumed), delivered and consumed, plus the newest loud (failure) line. Resolves
 *  no identity beyond the owner string already on disk: never calls herdr. `wss`, when given, scopes to those
 *  workspaces (as the rest of the board does); omitted, every workspace counts (`orq notice`'s summary line). */
export function summarizeByOwner(wss?: string[]): OwnerSummary[] {
  const byOwner = new Map<string, OwnerSummary & { failAt?: number }>();
  for (const e of allEvents()) {
    if (isSuperseded(e) || hasState(e.id, "acked")) continue;
    if (wss && (!e.ws || !wss.includes(e.ws))) continue;
    const owner = effectiveOwner(e), state = stateOf(e.id);
    const s = byOwner.get(owner) ?? { owner, pending: 0, delivered: 0, consumed: 0 };
    if (state === "consumed") s.consumed++; else if (state === "delivered") s.delivered++; else s.pending++;
    if (e.loud && (s.failAt === undefined || e.at > s.failAt)) { s.newestFailure = e.line; s.failAt = e.at; }
    byOwner.set(owner, s);
  }
  return [...byOwner.values()].map(({ failAt: _f, ...s }) => s).sort((a, b) => a.owner.localeCompare(b.owner));
}

/** A cheap signature of the inbox directory (path + mtime + size): changes whenever an event or marker file is
 *  added (every write here creates a new directory entry, never rewrites one), so a caller that redraws often (the
 *  board) can skip recomputing `summarizeByOwner()` when nothing changed, without reading any event's contents. */
export function inboxSignature(): string {
  const d = dir();
  try { const st = statSync(d); return `${d}|${st.mtimeMs}|${st.size}`; } catch { return `${d}|0`; }
}
