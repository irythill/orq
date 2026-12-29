// orq claim — owner of each issue among conductors of the same workspace (port of herdr-claim).
// .orquestra/<ID>/owner and .orquestra/.conductors/* hold one record each (format and identity: src/conductor-id.ts).
// Another conductor is refused while the owner is alive; a dead owner is taken over automatically.
//   name: the herdr workspace's label (the sidebar name, e.g. "emp: orq-cms-dsgn"), else the ORQ_CONDUCTOR_ID the user
//   chose. `--from <name>` finds a conductor's issues by any part of that name (or its id).
//   alive: in herdr, `herdr agent get` answers; elsewhere, claimed or refreshed in the last ORQ_CLAIM_TTL_H hours
//   (default 24).
// Without an identity, everything that writes in the caller's name is refused (exit 2). An owner recorded as
// <user>@<host> by an older orq is just another conductor: refused while alive, taken over with -f.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { conductorMeta, conductorRecord, IDENTITY_HELP, registrationFile, resolveConductor } from "../conductor-id.js";
import { execFile, spawnSync } from "../spawn.js";
import { writeAtomic } from "../fsutil.js";
import { ackIssue } from "../inbox.js";
import { acquire, release } from "../lock.js";
import { handoffFile } from "../notice.js";

export const USAGE = `orq claim [-w <workspace>] <ID> | -f <ID> | -r <ID> [--any] | -l | --register   issue owner among conductors (exit 1 = someone else's)
  -r <ID> --any   explicitly release a claim held by another pane or conductor
orq claim [-w <workspace>] --from <name> [-f]   a conductor's issues by its name (part of it is enough); -f takes them all`;

/** Who is running this conductor: `me` identifies it (see src/conductor-id.ts), "" when nothing does — callers must
 *  handle that, never replace it with a shared id. `name` is what the user calls it (the herdr workspace label while
 *  the pane is alive, else the ORQ_CONDUCTOR_ID they chose, else ""). Used for claim ownership, to address inbox events
 *  and as the author of `orq issue` log entries. `bind`: see resolveConductor. */
export function conductorIdentity(env: NodeJS.ProcessEnv = process.env, bind = true): { me: string; name: string; kind: "herdr" | "id" } {
  const { id, kind, chosen } = resolveConductor(env, bind);
  return { me: id, name: (kind === "herdr" ? herdrName(id) : "") || chosen, kind };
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

/** A `herdr agent get` result → owner alive. A timeout (busy daemon, slow herdr) must not read as a dead owner:
 *  only a clean non-zero exit means "not found". */
export function ownerAlive(r: { status: number | null; error?: NodeJS.ErrnoException }): boolean {
  if (r.error?.code === "ETIMEDOUT") return true;
  return r.status === 0;
}

export function aliveOwner(text: string): boolean {
  const id = field(text, "pane"), kind = field(text, "kind") || "herdr";
  if (kind === "herdr") return ownerAlive(spawnSync("herdr", ["agent", "get", id], { stdio: "ignore", timeout: 15_000 }));
  const ttl = Number(process.env.ORQ_CLAIM_TTL_H ?? 24) * 3600_000;
  return Date.now() - Date.parse(field(text, "at")) < ttl;
}

/** The agent herdr detects in `pane`, or "". */
const herdrAgent = (pane: string): string => String(herdrList(["agent", "get", pane])?.agent?.agent ?? "");

/** Records the conductor described by `env` in .orquestra/.conductors, on any backend. False without an identity.
 *  `launch`: called by `orq conductor` for an agent not started yet; `session` is the one it resumes, if any. */
export function registerConductor(ws: string, env: NodeJS.ProcessEnv = process.env, launch?: { session: string }): boolean {
  const { me, name, kind } = conductorIdentity(env, !launch);
  if (!me) return false;
  if (kind === "herdr") rmSync(handoffFile(me), { force: true }); // this pane is a live conductor again: drop a stale `orq handoff` redirect out of it
  const meta = conductorMeta(env, herdrAgent);
  writeAtomic(join(ws, ".orquestra", ".conductors", registrationFile(me, kind)),
    conductorRecord(me, kind, launch?.session ? { ...meta, sid: launch.session } : meta, name || (kind === "herdr" ? me : "")));
  return true;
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
      const alive = aliveOwner(t);
      // The herdr workspace's current label while the pane is alive; the name stored at claim time otherwise
      // (the user may have renamed the workspace since, or it may not be a herdr conductor at all).
      const n = (alive && (field(t, "kind") || "herdr") === "herdr" ? names.get(field(t, "pane")) ?? "" : "") || nameOf(t);
      console.log(`${d} ${n ? `"${n}" ` : ""}${t.replace(/ name=.*$/, "")} (${alive ? "alive" : "dead"})`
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
  const { me, name: myName, kind } = anyOwner ? { me: "", name: "", kind: "id" as const } : conductorIdentity(process.env, !readOnly);
  const ownerLine = () => conductorRecord(me, kind, conductorMeta(process.env, herdrAgent), myName);
  if (from !== undefined) {
    const q = from.toLowerCase();
    const liveNames = herdrNames(); // one herdr lookup for every issue being searched, not one per issue
    const hits = (existsSync(O) ? readdirSync(O).filter((x) => !x.startsWith(".")) : []).flatMap((d) => {
      const f = join(O, d, "owner");
      if (!existsSync(f)) return [];
      const t = readFileSync(f, "utf8").trim(), pane = field(t, "pane"), alive = aliveOwner(t);
      const live = alive && (field(t, "kind") || "herdr") === "herdr" ? liveNames.get(pane) ?? "" : "";
      const stored = nameOf(t), name = live || stored;
      const names = [live, stored].filter(Boolean);
      return pane !== me && (names.some((n) => n.toLowerCase().includes(q)) || pane.toLowerCase().includes(q))
        ? [{ id: d, f, pane, name, alive }] : [];
    });
    if (!hits.length) { console.log(`no issue owned by a conductor matching "${from}"`); return 1; }
    const owners = [...new Set(hits.map((h) => h.pane))];
    if (owners.length > 1) {
      console.log(`"${from}" matches more than one conductor; be more specific:`);
      for (const o of owners) console.log(`  ${hits.find((h) => h.pane === o)!.name || o} (${o})`);
      return 3;
    }
    for (const h of hits) console.log(`${h.id} "${h.name || h.pane}" (${h.alive ? "alive" : "dead"})`);
    if (mode !== "force") return 0;
    await acquire("claims", process.pid, `claim --from ${from}`);
    try { for (const h of hits) { rmSync(join(O, h.id, "last-owner"), { force: true }); writeAtomic(h.f, ownerLine()); } } finally { release("claims", process.pid); }
    console.log(`taken over: ${hits.map((h) => h.id).join(" ")} (now ${myName || me})`);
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
      if (aliveOwner(cur)) {
        console.log(`${id} is owned by another conductor (${cur}). Do not run it; tell the user (-f only with their OK).`);
        return 1;
      }
      console.log(`previous owner (${owner}) is gone; taking over ${id}`);
    }
    rmSync(join(O, id, "last-owner"), { force: true });
    writeAtomic(F, ownerLine());
    console.log(cur && owner === me && mode === "claim" ? `${id} is already yours` : `${id} is yours (${me})`);
    return 0;
  } finally { release("claims", process.pid); }
}
