// orq claim — owner of each issue among conductors of the same workspace (port of herdr-claim).
// .orquestra/<ID>/owner and .orquestra/.conductors/* hold one record each (format and identity: src/conductor-id.ts).
// Another conductor is refused while the owner can't be taken over (src/lease.ts); a dead one is taken over at
// once, an unknown one only after ORQ_CLAIM_TTL_H (default 24h) — earlier with -f.
//   name: the herdr workspace's label (the sidebar name, e.g. "emp: orq-cms-dsgn"), else the ORQ_CONDUCTOR_ID the user
//   chose. `--from <name>` finds a conductor's issues by any part of that name (or its id).
// Without an identity, everything that writes in the caller's name is refused (exit 2). An owner recorded as
// <user>@<host> by an older orq is just another conductor: refused while it can't be taken over, taken over with -f.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { conductorMeta, conductorRecord, IDENTITY_HELP, ownProc, registrationFile, resolveConductor } from "../conductor-id.js";
import { execFile, spawnSync } from "../spawn.js";
import { writeAtomic } from "../fsutil.js";
import { ackIssue } from "../inbox.js";
import { evaluate, procEvidence, sameProcess, ttlHours, type Judged } from "../lease.js";
import { acquire, release } from "../lock.js";
import { handoffFile } from "../notice.js";

export const USAGE = `orq claim [-w <workspace>] <ID> | -f <ID> | -r <ID> [--any] | -l | --register   issue owner among conductors (exit 1 = someone else's)
  -r <ID> --any   explicitly release a claim held by another pane or conductor
orq claim [-w <workspace>] --from <name> [-f]   a conductor's issues by its name (part of it is enough); -f takes them all`;

/** Who is running this conductor: `me` identifies it (see src/conductor-id.ts), "" when nothing does — callers must
 *  handle that, never replace it with a shared id. `name` is what the user calls it (the herdr workspace label while
 *  the pane is alive, else the ORQ_CONDUCTOR_ID they chose, else ""). `chosen`: see resolveConductor — "" for a
 *  session identified only by its harness's own session id (never set or allocated by the user or by `orq
 *  conductor`). Used for claim ownership, to address inbox events and as the author of `orq issue` log entries.
 *  `bind`: see resolveConductor. */
export function conductorIdentity(env: NodeJS.ProcessEnv = process.env, bind = true): { me: string; name: string; kind: "herdr" | "id"; chosen: string } {
  const { id, kind, chosen } = resolveConductor(env, bind);
  return { me: id, name: (kind === "herdr" ? herdrName(id) : "") || chosen, kind, chosen };
}

/** The Claude session name of a conductor of `ws` (what ListAgents shows): conductor-<workspace folder>, plus
 *  :<name> (its herdr label or chosen ORQ_CONDUCTOR_ID, slugged) so several conductors on one workspace can be told apart. */
export function sessionName(ws: string, name = ""): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `conductor-${basename(ws)}${slug ? `:${slug}` : ""}`;
}

const field = (text: string, k: string) => new RegExp(`${k}=(\\S+)`).exec(text)?.[1] ?? "";
export const nameOf = (text: string) => / name=(.*)$/m.exec(text)?.[1].trim() ?? "";

const herdrList = (args: string[]) => {
  const r = spawnSync("herdr", args, { encoding: "utf8", timeout: 5_000 });
  try { return JSON.parse(r.stdout).result; } catch { return undefined; }
};

/** pane_id -> the label of the herdr workspace holding it (the name the user sees), for every live pane. One
 *  `pane list` + one `workspace list` call, however many panes are being looked up. */
export function herdrNames(): Map<string, string> {
  const panes = herdrList(["pane", "list"])?.panes as { pane_id: string; workspace_id?: string }[] | undefined;
  const workspaces = herdrList(["workspace", "list"])?.workspaces as { workspace_id: string; label?: string }[] | undefined;
  const labelOf = new Map((workspaces ?? []).map((w) => [w.workspace_id, w.label ?? ""]));
  const out = new Map<string, string>();
  for (const p of panes ?? []) {
    const label = p.workspace_id ? labelOf.get(p.workspace_id) : undefined;
    if (label) out.set(p.pane_id, label);
  }
  return out;
}

/** The label of the herdr workspace holding `pane` (the name the user sees), or "". */
export function herdrName(pane: string): string {
  return herdrNames().get(pane) ?? "";
}

const herdrListAsync = (args: string[]) => new Promise<any>((res) =>
  execFile("herdr", args, { timeout: 5_000 }, (_e, stdout) => {
    try { res(JSON.parse(stdout).result); } catch { res(undefined); }
  }));

/** Same as herdrNames() for the given pane ids, but off the event loop (execFile, not spawnSync) — for a live,
 *  repeatedly-redrawn caller like the board, where blocking would freeze the whole UI while herdr answers. One
 *  `workspace list` is enough when the ids carry their workspace ("w8K:p1" -> "w8K"); `pane list` is only the
 *  fallback for ids that don't. */
export async function herdrNamesAsync(ids: string[]): Promise<Map<string, string>> {
  const workspaces = (await herdrListAsync(["workspace", "list"]))?.workspaces as { workspace_id: string; label?: string }[] | undefined;
  const labelOf = new Map((workspaces ?? []).map((w) => [w.workspace_id, w.label ?? ""]));
  const out = new Map<string, string>();
  const rest: string[] = [];
  for (const id of ids) {
    const label = labelOf.get(id.split(":")[0]);
    if (label) out.set(id, label); else rest.push(id);
  }
  if (rest.length) {
    const panes = (await herdrListAsync(["pane", "list"]))?.panes as { pane_id: string; workspace_id?: string }[] | undefined;
    for (const p of panes ?? []) {
      const label = p.workspace_id ? labelOf.get(p.workspace_id) : undefined;
      if (label && rest.includes(p.pane_id)) out.set(p.pane_id, label);
    }
  }
  return out;
}

/** The registration of a conductor `pane`/`kind` holds in `ws`, if it has one. */
function registrationOf(ws: string, pane: string, kind: string): string | undefined {
  try { return readFileSync(join(ws, ".orquestra", ".conductors", registrationFile(pane, kind as "herdr" | "id")), "utf8").trim() || undefined; }
  catch { return undefined; }
}

/** `cur`'s liveness verdict (src/lease.ts): whichever of the record itself and the conductor's registration in
 *  `ws` is fresher decides (src/lease.ts's `pickRecord`) — one renewal of either covers every issue the conductor
 *  holds. */
export function judgeOwner(ws: string, cur: string): Judged {
  const pane = field(cur, "pane"), kind = field(cur, "kind") || "herdr";
  return evaluate(cur, pane ? registrationOf(ws, pane, kind) : undefined);
}

/** Strictly alive (confirmed, not merely "not yet known to be taken over") — for `orq handoff`, which must only
 *  move a conductor it can confirm is still there. */
export function aliveOwner(ws: string, cur: string): boolean { return judgeOwner(ws, cur).liveness === "alive"; }

/** Can `cur`'s claim be taken over right now (dead, or unknown past ORQ_CLAIM_TTL_H)? What `claim`, `gc` and `ci`
 *  actually need: "is this still someone's", not "is it confirmed alive". */
export function canTakeOver(ws: string, cur: string): boolean { return judgeOwner(ws, cur).takeoverable; }

/** The agent herdr detects in `pane`, or "". */
const herdrAgent = (pane: string): string => String(herdrList(["agent", "get", pane])?.agent?.agent ?? "");

/** Whether `pane` is a Claude session identified purely by its own harness session id — `claude-<sid>`, matching
 *  `agent` and `sid`, never a chosen or orq-allocated one. The structural half of the `/clear` reclaim proof in
 *  `claim()`: `sameProcess` (the same real pid) alone isn't enough, since CLAUDE_PID is inherited by anything a
 *  Claude session's shell opens (a nested Codex, or an agent given its own ORQ_CONDUCTOR_ID) — this rules those
 *  out even if a pid happened to be (mis)trusted as Claude's own. */
function claudeSessionId(pane: string, agent: string, sid: string): boolean {
  return agent === "claude" && !!sid && pane === `claude-${sid}`;
}

/** Records the conductor described by `env` in .orquestra/.conductors, on any backend. False without an identity.
 *  `launch`: called by `orq conductor` for an agent not started yet; `session` is the one it resumes, if any. */
export function registerConductor(ws: string, env: NodeJS.ProcessEnv = process.env, launch?: { session: string }): boolean {
  const { me, name, kind } = conductorIdentity(env, !launch);
  if (!me) return false;
  if (kind === "herdr") rmSync(handoffFile(me), { force: true }); // this pane is a live conductor again: drop a stale `orq handoff` redirect out of it
  const meta = conductorMeta(env, herdrAgent);
  writeAtomic(join(ws, ".orquestra", ".conductors", registrationFile(me, kind)),
    conductorRecord(me, kind, launch?.session ? { ...meta, sid: launch.session } : meta, name || (kind === "herdr" ? me : ""), ownProc(env)));
  return true;
}

/** Registers this conductor in `ws` if it has no registration yet (rule: claiming registers you when you aren't),
 *  without ever clearing a handoff redirect (only `orq conductor` and `claim --register` do that, via
 *  `registerConductor`) — and does nothing at all when a redirect out of this conductor exists. */
function ensureRegistered(ws: string, env: NodeJS.ProcessEnv): void {
  const { me, name, kind } = conductorIdentity(env, false);
  if (!me || (kind === "herdr" && existsSync(handoffFile(me)))) return;
  const file = join(ws, ".orquestra", ".conductors", registrationFile(me, kind));
  if (existsSync(file)) return;
  writeAtomic(file, conductorRecord(me, kind, conductorMeta(env, herdrAgent), name || (kind === "herdr" ? me : ""), ownProc(env)));
}

const RENEW_MIN_MS = 60_000;

/** The throttled part of a renewal: rewrites `at=` alone in an EXISTING registration `id`/`kind` in `ws`, at most
 *  once a minute; a no-op when there's no such registration (never creates one — `ensureRegistered` does, on a
 *  claiming write), a redirect out of it exists, or `id` is empty. Keeps every other field verbatim: a caller that
 *  only has the id/kind resolved ahead of time (src/commands/conductor.ts's timer, after the agent it started has
 *  bound the launch and so can no longer be re-resolved from the wrapper's own env — see `renewConductor`) has no
 *  trustworthy fresh metadata to rewrite anyway. Best effort: a failed renewal never fails the caller's command. */
export function renewRegistrationAt(ws: string, id: string, kind: "herdr" | "id"): void {
  if (!id) return;
  try {
    if (kind === "herdr" && existsSync(handoffFile(id))) return;
    const file = join(ws, ".orquestra", ".conductors", registrationFile(id, kind));
    const cur = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    if (!cur) return;
    const at = Date.parse(field(cur, "at"));
    if (Number.isFinite(at) && Date.now() - at < RENEW_MIN_MS) return;
    writeAtomic(file, `${cur.replace(/ at=\S+/, ` at=${new Date().toISOString()}`)}\n`);
  } catch { /* best effort */ }
}

/** Renewal: rewrites the conductor's OWN registration's `at` (and changed metadata) in `ws`, at most once a
 *  minute. Never writes an owner file, never creates a registration (`ensureRegistered` does, on a claiming write),
 *  never clears a handoff redirect, and does nothing at all when one exists — a worker in its own herdr pane never
 *  becomes a conductor just by running orq. The id/kind are resolved without herdr, and the once-a-minute check
 *  happens before anything that could spawn a process (conductorMeta's herdr lookup for an unknown herdr agent):
 *  a throttled-out tick (most of them, on a 5-minute conductor timer or a tight `wait`/`inbox --wait` loop) must
 *  cost nothing. Best effort: a failed renewal never fails the caller's command. */
export function renewConductor(ws: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (!ws) return;
  try {
    const { id: me, kind } = resolveConductor(env, false);
    if (!me || (kind === "herdr" && existsSync(handoffFile(me)))) return;
    const file = join(ws, ".orquestra", ".conductors", registrationFile(me, kind));
    const cur = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    if (!cur) return;
    const at = Date.parse(field(cur, "at"));
    if (Number.isFinite(at) && Date.now() - at < RENEW_MIN_MS) return;
    writeAtomic(file, conductorRecord(me, kind, conductorMeta(env, herdrAgent), nameOf(cur), ownProc(env)));
  } catch { /* best effort */ }
}

/** Rule 9: refuses a second `orq conductor`/`orq up` under the same CHOSEN fixed id (outside herdr) while its
 *  existing registration in `ws` is judged alive (src/lease.ts) AND its `proc` is comparable, with a running pid
 *  whose start — when it can be told at all — doesn't differ: on macOS/Windows (no known start) a running,
 *  comparable pid is enough, so this refuses there too, not only on Linux; it still never refuses on a merely
 *  fresh lease with no process evidence to go with it. Looked up by the RESOLVED id (`id`, normalized), not the
 *  raw `chosen` value the user typed — they can differ (e.g. internal whitespace), and the registration is always
 *  filed under the former. Returns the registration text, for the caller's error message. */
export function duplicateHolder(ws: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { id, chosen, kind } = resolveConductor(env, false);
  if (!chosen || kind !== "id") return undefined;
  const reg = registrationOf(ws, id, "id");
  if (!reg) return undefined;
  const proc = procEvidence(reg);
  const aliveProof = !!proc?.comparable && proc.running && !(proc.startKnown && !proc.sameStart);
  return aliveProof && evaluate(reg, undefined).liveness === "alive" ? reg : undefined;
}

/** Exit code of `orq agent`, `orq verify` and `orq baseline` when the issue belongs to another conductor. */
export const NOT_OWNER = 5;

/** The issue whose folder (`<ws>/.orquestra/<ID>/`) holds `prefix`, and its owner file. */
function issueOfPrefix(prefix: string): { id: string; owner: string } | undefined {
  const m = /^(.*?\/\.orquestra)\/([^/]+)\/./i.exec(resolve(prefix).replace(/\\/g, "/"));
  return m ? { id: m[2], owner: join(m[1], m[2], "owner") } : undefined;
}

/** Whether `me` ("" = no identity) may dispatch on `prefix`: `refused` when the issue's owner file names anyone else,
 *  alive or not and whatever `orq handoff` redirects say; `warning` when nobody can tell who is asking. An owner file
 *  that can't be read throws: it must not pass for a free issue. */
function ownership(prefix: string, me: string): { refused?: string; warning?: string } {
  const issue = issueOfPrefix(prefix);
  if (!issue) return {};
  let cur = "";
  try { cur = readFileSync(issue.owner, "utf8").trim(); } catch (e) {
    if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
  }
  const owner = field(cur, "pane"), name = nameOf(cur);
  if (!cur || (me && owner === me)) return {};
  const who = `${owner || "an unreadable owner record"}${name && name !== owner ? ` ("${name}")` : ""}`;
  return me
    ? { refused: `${issue.id} is owned by another conductor: ${who}; this session is ${me}. Nothing started. Stop and tell the user, or take it over first with \`orq claim ${issue.id}\` (-f only with their OK).` }
    : { warning: `warning: ${issue.id} is owned by ${who}, and this session has no conductor identity: starting anyway` };
}

/** An early, unlocked look at the same rule, for a caller with work to do before `dispatchAsOwner` decides: the
 *  refusal message, or undefined. An owner file that can't be read right now is left to the locked check. */
export function dispatchRefusal(prefix: string, me: string): string | undefined {
  try { return ownership(prefix, me).refused; } catch { return undefined; }
}

/** The fence of every dispatch on an issue: checks that `me` owns it and runs `commit`, which writes the record that
 *  makes the run exist (`<prefix>.job.json`), under the same `claims` lock as a takeover. So a takeover comes fully
 *  before (false: refused, message printed, `commit` not called) or after it (already dispatched). `commit` is
 *  synchronous and must only touch files: no git, network, herdr or other lock while `claims` is held. */
export async function dispatchAsOwner(prefix: string, me: string, commit: () => void): Promise<boolean> {
  const issue = issueOfPrefix(prefix);
  if (!issue) { commit(); return true; }
  try {
    await acquire("claims", process.pid, `dispatch ${issue.id}`, 1, undefined, 100);
    const { refused, warning } = ownership(prefix, me);
    if (refused) { console.error(refused); return false; }
    if (warning) console.error(warning);
    commit();
    return true;
  } finally { release("claims", process.pid); }
}

/** Manages issue ownership and serializes changes with the claims lock. */
export async function claim(argv: string[]): Promise<number> {
  let ws = process.cwd(), mode = "claim", id: string | undefined, from: string | undefined, anyOwner = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-w") ws = resolve(argv[++i]);
    else if (a === "--from") from = argv[++i];
    else if (a === "--any") anyOwner = true;
    else if (a === "-f") mode = "force"; else if (a === "-r") mode = "release"; else if (a === "-l") mode = "list";
    else if (a === "--register") mode = "register";
    else if (!a.startsWith("-")) id = a; else { console.error(USAGE); return 2; }
  }
  if (anyOwner && (mode !== "release" || from !== undefined)) { console.error(USAGE); return 2; }
  const O = join(ws, ".orquestra");
  if (mode === "list") {
    const names = herdrNames(); // one herdr lookup for every issue in this listing, not one per issue
    for (const d of existsSync(O) ? readdirSync(O).filter((x) => !x.startsWith(".")) : []) {
      const f = join(O, d, "owner");
      if (!existsSync(f)) continue;
      const t = readFileSync(f, "utf8").trim();
      const { liveness } = judgeOwner(ws, t);
      // The herdr workspace's current label while the pane is confirmed alive; the name stored at claim time
      // otherwise (the user may have renamed the workspace since, it may be unknown, or not a herdr conductor at all).
      const n = (liveness === "alive" && (field(t, "kind") || "herdr") === "herdr" ? names.get(field(t, "pane")) ?? "" : "") || nameOf(t);
      console.log(`${d} ${n ? `"${n}" ` : ""}${t.replace(/ name=.*$/, "")} (${liveness})`
        + ` session=${sessionName(ws, n)}`);
    }
    return 0;
  }
  if (from === "") { console.error(USAGE); return 2; }
  if (from === undefined && mode !== "register" && !id) { console.error("give the issue ID"); return 2; }
  const readOnly = from !== undefined && mode !== "force";
  if (!readOnly && !anyOwner && !resolveConductor().id) {
    console.error(`orq claim: this session has no conductor identity, so nothing was changed. ${IDENTITY_HELP}`);
    return 2;
  }
  if (mode === "register") { registerConductor(ws); return 0; }
  const { me, name: myName, kind, chosen: myChosen } = anyOwner ? { me: "", name: "", kind: "id" as const, chosen: "" } : conductorIdentity(process.env, !readOnly);
  if (me && !readOnly) renewConductor(ws, process.env); // a write: keep this conductor's own lease fresh too
  const myProc = me ? ownProc(process.env) : undefined;
  const ownerLine = () => conductorRecord(me, kind, conductorMeta(process.env, herdrAgent), myName, myProc);
  if (from !== undefined) {
    const q = from.toLowerCase();
    const liveNames = herdrNames(); // one herdr lookup for every issue being searched, not one per issue
    const hits = (existsSync(O) ? readdirSync(O).filter((x) => !x.startsWith(".")) : []).flatMap((d) => {
      const f = join(O, d, "owner");
      if (!existsSync(f)) return [];
      const t = readFileSync(f, "utf8").trim(), pane = field(t, "pane"), { liveness } = judgeOwner(ws, t);
      const live = liveness === "alive" && (field(t, "kind") || "herdr") === "herdr" ? liveNames.get(pane) ?? "" : "";
      const stored = nameOf(t), name = live || stored;
      const names = [live, stored].filter(Boolean);
      return pane !== me && (names.some((n) => n.toLowerCase().includes(q)) || pane.toLowerCase().includes(q))
        ? [{ id: d, f, pane, name, liveness }] : [];
    });
    if (!hits.length) { console.log(`no issue owned by a conductor matching "${from}"`); return 1; }
    const owners = [...new Set(hits.map((h) => h.pane))];
    if (owners.length > 1) {
      console.log(`"${from}" matches more than one conductor; be more specific:`);
      for (const o of owners) console.log(`  ${hits.find((h) => h.pane === o)!.name || o} (${o})`);
      return 3;
    }
    for (const h of hits) console.log(`${h.id} "${h.name || h.pane}" (${h.liveness})`);
    if (mode !== "force") return 0;
    // `hits` was listed before the lock: an issue may have changed hands since. Re-read each one under the lock
    // and take only those still owned by the matched conductor (`h.pane`); one that changed hands (taken over, or
    // released) in between is left alone and reported, never taken from whoever actually holds it now.
    const taken: string[] = [], skipped: string[] = [];
    await acquire("claims", process.pid, `claim --from ${from}`);
    try {
      ensureRegistered(ws, process.env);
      for (const h of hits) {
        const nowCur = existsSync(h.f) ? readFileSync(h.f, "utf8").trim() : "";
        if (field(nowCur, "pane") !== h.pane) { skipped.push(h.id); continue; }
        rmSync(join(O, h.id, "last-owner"), { force: true });
        writeAtomic(h.f, ownerLine());
        taken.push(h.id);
      }
    } finally { release("claims", process.pid); }
    if (skipped.length) console.log(`skipped (changed hands since listed): ${skipped.join(" ")}`);
    if (!taken.length) return 1;
    console.log(`taken over: ${taken.join(" ")} (now ${myName || me})`);
    return 0;
  }
  if (!id) return 2;
  mkdirSync(join(O, id), { recursive: true });
  const F = join(O, id, "owner");
  await acquire("claims", process.pid, `claim ${id}`); // one claim at a time
  try {
    const cur = existsSync(F) ? readFileSync(F, "utf8").trim() : "";
    const owner = field(cur, "pane");
    if (mode === "release") {
      if (cur && !anyOwner && owner !== me) { console.log(`${id} belongs to ${owner}; not releasing it`); return 1; }
      // Ack while the owner file still resolves events to this conductor (effectiveOwner reads it): a normal
      // release acks the caller's own already-consumed events. `-r --any` releases someone else's claim — the
      // caller never acted on its events, so it acks none (and has no real identity to ack as: me is "").
      if (!anyOwner) ackIssue(ws, id, me);
      if (cur) writeAtomic(join(O, id, "last-owner"), `${cur}\n`);
      rmSync(F, { force: true });
      console.log(`${id} released`); return 0;
    }
    if (cur && mode === "claim" && owner !== me) {
      // The same process as the recorded owner, under a different id (Claude's session id changes on /clear, its
      // pid does not): this is really us, so take it over regardless of liveness. Both ids must be Claude's own
      // harness-session ones (never chosen or allocated) on top of the pid match: CLAUDE_PID is inherited by
      // anything a Claude session's shell opens, so the pid alone could otherwise mistake a nested session for it.
      const sameClaudeSession = kind === "id" && !myChosen
        && claudeSessionId(me, "claude", conductorMeta(process.env, herdrAgent).sid)
        && claudeSessionId(owner, field(cur, "agent"), field(cur, "sid"));
      if (sameProcess(cur, myProc) && sameClaudeSession) {
        console.log(`${id}: reclaiming from ${owner} (same process, new session after /clear)`);
      } else {
        const v = judgeOwner(ws, cur);
        if (!v.takeoverable) {
          const why = v.liveness === "unknown"
            ? ` — status unknown; refused until confirmed dead, or taken over automatically after ORQ_CLAIM_TTL_H (${ttlHours()}h; -f takes over now)`
            : "";
          console.log(`${id} is owned by another conductor (${cur})${why}. Do not run it; tell the user (-f only with their OK).`);
          return 1;
        }
        console.log(`previous owner (${owner}) is ${v.liveness}; taking over ${id}`);
      }
    }
    ensureRegistered(ws, process.env);
    rmSync(join(O, id, "last-owner"), { force: true });
    writeAtomic(F, ownerLine());
    console.log(cur && owner === me && mode === "claim" ? `${id} is already yours` : `${id} is yours (${me})`);
    return 0;
  } finally { release("claims", process.pid); }
}
