/**
 * Who still owns a claim: one liveness rule for `claim`, `claim -l`, `--from`, board/dash, `gc`, `ci` and `handoff`,
 * with or without herdr. A record (an issue's `owner`, or a conductor's `.conductors/` registration) is judged
 * `alive | unknown | dead`:
 *   - a live herdr agent, or a comparable `proc=` whose pid is running with a matching start, is `alive`;
 *   - a comparable `proc=` whose pid is gone or whose start differs, or an unreadable `at=`, is `dead` at once;
 *   - otherwise the lease (`at=`, 15 minutes, capped by ORQ_CLAIM_TTL_H when that is shorter) decides: fresh is
 *     `alive`, stale is `unknown` — refused like `alive`, but takeoverable once ORQ_CLAIM_TTL_H (default 24h) has
 *     passed, not before. Only `dead`, or `unknown` past that TTL, can be taken over.
 * `judge` is pure (record text + evidence already gathered + now); `evaluate`/`evaluateAsync` are the thin sync/async
 * wrappers that gather that evidence (herdr, process, lease) for a caller that already has the record text(s) on
 * hand — the async one for the board (must never block its redraw on herdr), the sync one for everyone else.
 * No dependency on conductor-id.ts or claim.ts: those import this module, not the other way around.
 */
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { alive } from "./lock.js";
import { execFile, spawnSync } from "./spawn.js";

export type Liveness = "alive" | "unknown" | "dead";
export interface Verdict { liveness: Liveness; takeoverable: boolean }
export interface Judged extends Verdict { record: string }

const LEASE_MS = 15 * 60_000;
const token = (s: string) => s.trim().replace(/\s+/g, "_");
export const field = (text: string, k: string): string => new RegExp(`(?:^|\\s)${k}=(\\S+)`).exec(text)?.[1] ?? "";

/** An unset, non-numeric or negative ORQ_CLAIM_TTL_H means 24 (hours). */
export function ttlHours(raw: string | undefined = process.env.ORQ_CLAIM_TTL_H): number {
  const n = Number(raw);
  return raw === undefined || raw === "" || !Number.isFinite(n) || n < 0 ? 24 : n;
}

// --- process identity: proc=<pid>:<start>@<host> ------------------------------------------------------------------

/** Hostname + platform + (Linux) the pid namespace (`/proc/self/ns/pid`): a sandboxed agent or WSL shares the
 *  hostname but not the pids, so pids are only ever compared when this matches on both sides. */
export function hostToken(): string {
  let pidns = "";
  if (process.platform === "linux") { try { pidns = readlinkSync("/proc/self/ns/pid"); } catch { /* unavailable */ } }
  return token(`${hostname()}~${process.platform}${pidns ? `~${pidns}` : ""}`);
}

/** The boot id plus `/proc/<pid>/stat`'s starttime field: identifies a process against pid reuse. Linux only;
 *  undefined elsewhere, or when either file can't be read (the comm field is parenthesized and may itself contain
 *  spaces or parens, so the real fields start right after the LAST ')'). */
export function processStart(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    const starttime = after[19]; // field 22 overall (state is field 3, the first one after the comm)
    return bootId && starttime ? `${bootId}:${starttime}` : undefined;
  } catch { return undefined; }
}

/** The `proc=` value for `pid` on this host, or undefined when `pid` isn't ours to record — never a comparable
 *  pid that is already gone. `start` is "-" where it can't be told (non-Linux). */
export function formatProc(pid: number, host = hostToken()): string | undefined {
  if (!(pid > 0) || !alive(pid)) return undefined;
  return `${pid}:${processStart(pid) ?? "-"}@${host}`;
}

function splitProc(value: string): { pid: number; start: string; host: string } | undefined {
  const m = /^(\d+):([^@]*)@(.*)$/.exec(value);
  return m ? { pid: Number(m[1]), start: m[2], host: m[3] } : undefined;
}

/** The record's `proc=` field, parsed, or undefined when absent or malformed. */
export function parseProc(record: string): { pid: number; start: string; host: string } | undefined {
  const v = field(record, "proc");
  return v ? splitProc(v) : undefined;
}

/** Whether `record`'s `proc=` is this same still-running process, by pid, host and a KNOWN matching start (e.g. the
 *  same Claude process across a `/clear`, whose session id changes but whose pid does not). */
export function sameProcess(record: string, mine: string | undefined): boolean {
  const a = parseProc(record), b = mine ? splitProc(mine) : undefined;
  return !!a && !!b && a.host === b.host && a.pid === b.pid && a.start !== "-" && a.start === b.start;
}

export interface ProcEvidence { comparable: boolean; running: boolean; startKnown: boolean; sameStart: boolean }

/** Live evidence for `record`'s `proc=` field against the process actually running on THIS machine right now;
 *  undefined when the record carries no `proc=` at all (older record, or none could be told when it was written). */
export function procEvidence(record: string): ProcEvidence | undefined {
  const p = parseProc(record);
  if (!p) return undefined;
  const comparable = p.host === hostToken();
  if (!comparable) return { comparable, running: false, startKnown: false, sameStart: false };
  const running = alive(p.pid);
  if (!running) return { comparable, running, startKnown: false, sameStart: false };
  const cur = processStart(p.pid), startKnown = p.start !== "-" && cur !== undefined;
  return { comparable, running, startKnown, sameStart: startKnown && cur === p.start };
}

// --- herdr evidence --------------------------------------------------------------------------------------------

export type HerdrAnswer = "found" | "not_found" | "other";

/** `herdr agent get`'s result, classified: a clean exit is `found`; herdr's own `agent_not_found` answer is
 *  `not_found`; anything else (timeout, `server_not_running`, no binary, unparsable output) is `other` —
 *  inconclusive, never read as dead. */
export function classifyHerdr(r: { status: number | null; stdout?: string; stderr?: string }): HerdrAnswer {
  if (r.status === 0) return "found";
  return /"code"\s*:\s*"agent_not_found"/.test(`${r.stdout ?? ""}\n${r.stderr ?? ""}`) ? "not_found" : "other";
}

function herdrEvidenceSync(record: string): HerdrAnswer | undefined {
  const pane = field(record, "pane");
  if ((field(record, "kind") || "herdr") !== "herdr" || !pane) return undefined;
  return classifyHerdr(spawnSync("herdr", ["agent", "get", pane], { encoding: "utf8", timeout: 15_000 }));
}

function herdrEvidenceAsync(record: string): Promise<HerdrAnswer | undefined> {
  const pane = field(record, "pane");
  if ((field(record, "kind") || "herdr") !== "herdr" || !pane) return Promise.resolve(undefined);
  return new Promise((res) => execFile("herdr", ["agent", "get", pane], { timeout: 15_000 },
    (err, stdout, stderr) => res(classifyHerdr({ status: err ? null : 0, stdout, stderr }))));
}

// --- the rule --------------------------------------------------------------------------------------------------

/** Judges one record from evidence already gathered. Order: a live/dead herdr answer settles it; else a comparable
 *  `proc=` (pid gone, or present with a known differing start) settles it dead, or (present, start known and equal)
 *  alive; else the lease: `at=` fresher than the lease (15 min, or ORQ_CLAIM_TTL_H when that is shorter) is alive,
 *  older (or more than that far in the future — clock skew) is unknown, unreadable is dead. `takeoverable` is dead,
 *  or unknown and older than ORQ_CLAIM_TTL_H (default 24h; unset/non-numeric/negative also means 24). */
export function judge(record: string, herdr: HerdrAnswer | undefined, proc: ProcEvidence | undefined,
  now = Date.now(), ttlH = ttlHours()): Verdict {
  if (herdr === "found") return { liveness: "alive", takeoverable: false };
  if (herdr === "not_found") return { liveness: "dead", takeoverable: true };
  if (proc?.comparable) {
    if (!proc.running) return { liveness: "dead", takeoverable: true };
    if (proc.startKnown) return proc.sameStart ? { liveness: "alive", takeoverable: false } : { liveness: "dead", takeoverable: true };
  }
  const atRaw = field(record, "at"), at = atRaw ? Date.parse(atRaw) : NaN;
  if (!atRaw || Number.isNaN(at)) return { liveness: "dead", takeoverable: true };
  const ttlMs = Math.max(0, ttlH) * 3_600_000, leaseMs = Math.min(LEASE_MS, ttlMs), age = now - at;
  if (age >= -leaseMs && age < leaseMs) return { liveness: "alive", takeoverable: false };
  return { liveness: "unknown", takeoverable: age >= ttlMs };
}

/** The owner record or the conductor's registration, whichever has the later `at=` (the whole record, fields are
 *  never mixed): one renewal of either covers every issue a conductor holds. */
export function pickRecord(owner?: string, registration?: string): string {
  const a = owner ?? "", b = registration ?? "";
  if (!a) return b;
  if (!b) return a;
  const atA = Date.parse(field(a, "at")), atB = Date.parse(field(b, "at"));
  if (Number.isNaN(atA)) return b;
  if (Number.isNaN(atB)) return a;
  return atB > atA ? b : a;
}

/** Judges whichever of `owner`/`registration` is the current record (see `pickRecord`), gathering herdr and process
 *  evidence itself. Synchronous: blocks on herdr (claim, gc, ci, handoff — everyone but the board). */
export function evaluate(owner: string | undefined, registration: string | undefined, now = Date.now(), ttlH = ttlHours()): Judged {
  const record = pickRecord(owner, registration);
  if (!record) return { liveness: "dead", takeoverable: true, record };
  return { ...judge(record, herdrEvidenceSync(record), procEvidence(record), now, ttlH), record };
}

/** Same as `evaluate`, off the event loop (the board must never block its redraw on a slow/busy herdr). */
export async function evaluateAsync(owner: string | undefined, registration: string | undefined, now = Date.now(), ttlH = ttlHours()): Promise<Judged> {
  const record = pickRecord(owner, registration);
  if (!record) return { liveness: "dead", takeoverable: true, record };
  return { ...judge(record, await herdrEvidenceAsync(record), procEvidence(record), now, ttlH), record };
}
