/**
 * Who conducts: the one resolver of a conductor's identity, and the metadata kept next to it in the owner
 * (`.orquestra/<ID>/owner`) and registration (`.orquestra/.conductors/*`) records. Everything here is read from an
 * environment passed in, so `orq conductor` can describe the agent it is about to start with that agent's own.
 *   identity   HERDR_PANE_ID, else ORQ_CONDUCTOR_ID, else the harness's own session; none of them = no identity.
 *              An id `orq conductor` passed on counts only for the session it started, not for one opened inside.
 *              Never `<user>@<host>`: every conductor of a machine would share it.
 *   record     "pane=<id> kind=<herdr|id> account=<a> at=<iso> agent=<a> sid=<harness session> transport=<address>
 *              name=<what the user calls it>": one line, `name` last because it may hold spaces. Records written before
 *              `agent`, `sid` and `transport` existed stay valid; readers get "" for those.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createExclusive } from "./fsutil.js";
import { formatProc, procEvidence } from "./lease.js";
import { stateDir } from "./paths.js";

type Env = NodeJS.ProcessEnv;

/** Written for metadata that cannot be told, instead of a guess. */
export const UNKNOWN = "unknown";

/** What each harness puts in the environment of the commands it runs. `session` is its session id; `holder` tells one
 *  running session from another. Only variables found in the harness's documentation, source or binary:
 *  code.claude.com/docs/en/env-vars, openai/codex codex-rs/protocol/src/shell_environment.rs, anomalyco/opencode
 *  packages/core/src/tool/plugin/shell.ts, and the agy and copilot executables (copilot's only tells that copilot is
 *  there). Claude's session id changes on /clear, its pid does not. */
const HARNESSES: Record<string, { session?: string; holder: string[] }> = {
  claude: { session: "CLAUDE_CODE_SESSION_ID", holder: ["CLAUDE_PID", "CLAUDE_CODE_SESSION_ID"] },
  codex: { session: "CODEX_THREAD_ID", holder: ["CODEX_THREAD_ID"] },
  opencode: { session: "OPENCODE_SESSION_ID", holder: ["OPENCODE_SESSION_ID"] },
  antigravity: { session: "ANTIGRAVITY_CONVERSATION_ID", holder: ["ANTIGRAVITY_CONVERSATION_ID"] },
  copilot: { holder: ["COPILOT_AGENT_SESSION_ID"] },
};
const HARNESS_VARS = [...new Set(Object.values(HARNESSES).flatMap((h) => h.holder))];

/** "<key> <id>", set by `orq conductor` for the agent it starts: everything started inside that agent inherits it with
 *  ORQ_CONDUCTOR_ID, so the id alone doesn't prove who is asking. See `holdsLaunch`. */
const LAUNCH = "ORQ_CONDUCTOR_LAUNCH";

/** `orq conductor`'s own process identity (src/lease.ts's `proc=` format: `<pid>:<start>@<host>`), set for the agent
 *  it starts (src/commands/conductor.ts): a non-Claude agent has no session env var of its own that names its
 *  process, so `ownProc` falls back to this one — alive exactly as long as the orq conductor command blocked
 *  waiting on that agent runs. Claude sets CLAUDE_PID itself, which `ownProc` prefers when the resolved agent is
 *  actually Claude. Computed once, by `orq conductor`, on ITS OWN host/pid namespace — a sandboxed descendant (a
 *  nested Codex, a container) may not be able to compare it against anything local, so it is carried verbatim
 *  rather than reinterpreted against whatever pid namespace happens to be running the command that reads it. */
const PROC = "ORQ_CONDUCTOR_PROC";

export interface ConductorId {
  id: string; // "" = no identity
  kind: "herdr" | "id";
  chosen: string; // ORQ_CONDUCTOR_ID as the user wrote it; "" when unset, allocated by orq or another session's
}

/** A value fit for a space-separated record. */
const token = (s: string) => s.trim().replace(/\s+/g, "_");

function launchOf(env: Env): { key: string; id: string } | undefined {
  const m = /^([\w-]+) (.+)$/s.exec(env[LAUNCH] ?? "");
  return m ? { key: m[1], id: m[2] } : undefined;
}

const holderFile = (key: string) => join(stateDir(), "conductors", key);
const readHolder = (key: string): string | undefined => { try { return readFileSync(holderFile(key), "utf8"); } catch { return undefined; } };

/** The harness sessions visible in `env`, as "<agent>:<holder value>". */
function visibleSessions(env: Env): string[] {
  return Object.entries(HARNESSES).flatMap(([agent, h]) => {
    const value = h.holder.map((v) => env[v]).find(Boolean);
    return value ? [`${agent}:${token(value)}`] : [];
  });
}
const harnessOf = (session: string) => session.slice(0, session.indexOf(":"));

/** Whether the session in `env` holds the launch. The first one to use the launch's id does, for good: what it shows, even
 *  nothing, is written to <state>/conductors/<key> (unless `bind` is false) and any other session is refused. One rule
 *  for every harness, so two sessions that look different never share the id. Several harnesses at once, or one other
 *  than the launched, are always a nested session. */
function holdsLaunch(env: Env, key: string, bind: boolean): boolean {
  const seen = visibleSessions(env), mine = seen.join(" "), agent = env.ORQ_CONDUCTOR_AGENT ?? "", holder = readHolder(key);
  if (holder !== undefined) return holder === mine;
  if (seen.length > 1 || (seen.length && Object.hasOwn(HARNESSES, agent) && harnessOf(seen[0]) !== agent)) return false;
  if (!bind) return true;
  try { return createExclusive(holderFile(key), mine) || readHolder(key) === mine; } catch { return false; }
}

/** Whether the ORQ_CONDUCTOR_* values in `env` are its own session's. A session in a herdr pane, or with another id set
 *  inside the launch, has its own identity: it doesn't use the launch's, so it is never asked to hold it. */
function ownsLaunch(env: Env, bind: boolean): boolean {
  const launch = launchOf(env);
  return !launch || (!env.HERDR_PANE_ID && env.ORQ_CONDUCTOR_ID?.trim() === launch.id && holdsLaunch(env, launch.key, bind));
}

/** The agent behind `env` and its harness session id; "" = can't tell. With several harnesses visible inside a launch, the
 *  conductor's is left out. */
function sessionIn(env: Env, own: boolean): { agent: string; session: string } {
  let agent = own ? env.ORQ_CONDUCTOR_AGENT ?? "" : "";
  if (!agent) {
    const launch = launchOf(env), holder = launch && readHolder(launch.key);
    let seen = visibleSessions(env);
    if (!own && seen.length > 1) seen = seen.filter((s) => holder ? s !== holder : harnessOf(s) !== env.ORQ_CONDUCTOR_AGENT);
    if (seen.length === 1) agent = harnessOf(seen[0]);
  }
  const variable = Object.hasOwn(HARNESSES, agent) ? HARNESSES[agent].session : undefined;
  return { agent, session: (variable && env[variable]) || "" };
}

/** Resolves the conductor's identity from `env`, without calling herdr. `bind` false only looks: see `holdsLaunch`. */
export function resolveConductor(env: Env = process.env, bind = true): ConductorId {
  const launch = launchOf(env), given = env.ORQ_CONDUCTOR_ID?.trim() ?? "", own = ownsLaunch(env, bind);
  const set = own || given !== launch?.id ? given : "";
  const chosen = launch && set === `orq-${launch.key}` ? "" : set;
  if (env.HERDR_PANE_ID) return { id: env.HERDR_PANE_ID, kind: "herdr", chosen };
  const { agent, session } = sessionIn(env, own);
  return { id: set ? token(set) : session ? token(`${agent}-${session}`) : "", kind: "id", chosen };
}

/** Prepares the environment of an agent `orq conductor` starts: the id the user chose or, outside herdr, a new one, tied
 *  to this launch (in herdr the pane is the identity: nothing to tie). An id inherited from an outer conductor and the outer harness's variables are dropped. */
export function conductorEnv(env: Env): Env {
  const out = { ...env }, key = randomUUID();
  if (out.ORQ_CONDUCTOR_ID?.trim() === launchOf(env)?.id) delete out.ORQ_CONDUCTOR_ID;
  for (const v of [LAUNCH, PROC, ...HARNESS_VARS]) delete out[v];
  if (!out.ORQ_CONDUCTOR_ID?.trim() && !out.HERDR_PANE_ID) out.ORQ_CONDUCTOR_ID = `orq-${key}`;
  if (out.ORQ_CONDUCTOR_ID?.trim() && !out.HERDR_PANE_ID) out[LAUNCH] = `${key} ${out.ORQ_CONDUCTOR_ID.trim()}`;
  return out;
}

/** Sets ORQ_CONDUCTOR_PROC to this process's own proc= value: called once by `orq conductor` (this command's own
 *  process) right before it starts the agent, on the env `conductorEnv` just built for that launch. Left out when
 *  this process's own liveness can't even be told about itself (shouldn't happen). */
export function withOwnProc(env: Env): Env {
  const proc = formatProc(process.pid);
  return proc ? { ...env, [PROC]: proc } : { ...env };
}

/** The environment for what a conductor's run starts (an agent, a test suite), without anything that resolves to the
 *  conductor: its id, its harness session and, when the run has no pane of its own, its herdr pane. */
export function workerEnv(env: Env, conductorPane = ""): Env {
  const out = { ...env };
  for (const v of ["ORQ_CONDUCTOR_ID", LAUNCH, PROC, "ORQ_CONDUCTOR_AGENT", "ORQ_CONDUCTOR_ACCOUNT", "ORQ_REVIEW_RETRY_OWNER", ...HARNESS_VARS]) delete out[v];
  if (conductorPane && out.HERDR_PANE_ID === conductorPane) delete out.HERDR_PANE_ID;
  return out;
}

export interface ConductorMeta { agent: string; account: string; sid: string; transport: string }

/** What is known about the conductor besides its id. `account` is the config folder's name for Claude and the account
 *  given to `orq conductor` for any other agent. `paneAgent` asks herdr what runs in a pane, only when `env` can't tell. */
export function conductorMeta(env: Env = process.env, paneAgent: (pane: string) => string = () => ""): ConductorMeta {
  const own = ownsLaunch(env, false);
  const agent = sessionIn(env, own).agent || (env.HERDR_PANE_ID ? paneAgent(env.HERDR_PANE_ID) : "");
  const variable = Object.hasOwn(HARNESSES, agent) ? HARNESSES[agent].session : undefined;
  const account = agent === "claude" ? basename(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"))
    : agent && own && agent === env.ORQ_CONDUCTOR_AGENT ? env.ORQ_CONDUCTOR_ACCOUNT : "";
  return {
    agent: agent || UNKNOWN, account: account || UNKNOWN, sid: (variable && env[variable]) || UNKNOWN,
    transport: env.HERDR_PANE_ID ? `herdr:${env.HERDR_PANE_ID}` : env.TMUX && env.TMUX_PANE ? `tmux:${env.TMUX_PANE}` : "plain",
  };
}

/** `value` (an ORQ_CONDUCTOR_PROC carried verbatim from `orq conductor`), unless it can be proven stale from here:
 *  comparable to our own host/pid namespace AND (the pid is gone, or running with a different start). Otherwise
 *  — including when it can't be compared at all, e.g. a sandboxed descendant in another pid namespace — it is
 *  trusted as written, since `orq conductor` computed it correctly against its own, real vantage point. */
function verbatimProc(value: string): string | undefined {
  const ev = procEvidence(`proc=${value}`);
  if (!ev) return undefined; // malformed
  return ev.comparable && (!ev.running || (ev.startKnown && !ev.sameStart)) ? undefined : value;
}

/** This session's own process identity (src/lease.ts's `proc=` format), for a record it is about to write — never
 *  someone else's. Both paths require this session to actually hold the launch (`ownsLaunch`) — a nested session,
 *  or one given its own ORQ_CONDUCTOR_ID inside a launch it doesn't hold, must never borrow the outer conductor's
 *  process identity, whatever its own metadata otherwise self-reports (`conductorMeta`'s `agent`, used only for
 *  display, is allowed to still say "claude" there). Claude's own CLAUDE_PID, but ONLY when the session's resolved
 *  agent is ALSO actually Claude (CLAUDE_PID is set for, and inherited by, any process a Claude session's shell
 *  opens, including a nested Codex); else ORQ_CONDUCTOR_PROC (the `orq conductor` command blocked waiting on this
 *  agent, verbatim — see `verbatimProc`). Undefined when neither applies. */
export function ownProc(env: Env): string | undefined {
  const own = ownsLaunch(env, false);
  if (!own) return undefined;
  if (sessionIn(env, own).agent === "claude" && env.CLAUDE_PID) {
    const pid = Number(env.CLAUDE_PID);
    return Number.isFinite(pid) && pid > 0 ? formatProc(pid) : undefined;
  }
  return env.ORQ_CONDUCTOR_PROC ? verbatimProc(env.ORQ_CONDUCTOR_PROC) : undefined;
}

/** The line stored in an owner or registration file. `proc`: see `ownProc`; left out when undefined (unknown, or
 *  not this session's own process to record). */
export function conductorRecord(id: string, kind: ConductorId["kind"], meta: ConductorMeta, name = "", proc?: string): string {
  return `pane=${id} kind=${kind} account=${token(meta.account)} at=${new Date().toISOString()} agent=${token(meta.agent)}`
    + ` sid=${token(meta.sid)} transport=${token(meta.transport)}${proc ? ` proc=${proc}` : ""}${name ? ` name=${name.replace(/\s+/g, " ")}` : ""}\n`;
}

/** The registration file name of a conductor. Outside herdr ids are free text, so a hash keeps "a.b" and "a_b" apart. */
export function registrationFile(id: string, kind: ConductorId["kind"]): string {
  const slug = id.replace(/[^A-Za-z0-9_-]/g, "_");
  return kind === "herdr" ? slug : `${slug.slice(0, 60)}.${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}

const field = (text: string, k: string) => new RegExp(`(?:^|\\s)${k}=(\\S+)`).exec(text)?.[1] ?? "";

/** The Claude config folder's name in a record, or "" when its conductor is not known to be Claude. Records without
 *  `agent` always held it in `account`, where another agent's was written as `<agent>:<account>`. */
export function claudeAccountOf(record: string): string {
  const agent = field(record, "agent");
  return !agent || agent === "claude" ? field(record, "account") : "";
}

/** A record's account for display: `<agent>:<account>` for a known agent other than Claude. */
export function accountLabel(record: string): string {
  const agent = field(record, "agent"), account = field(record, "account");
  return agent && agent !== "claude" && agent !== UNKNOWN ? `${agent}:${account}` : account;
}

/** How to get an identity, for the commands that need one. */
export const IDENTITY_HELP = `Open the session with \`orq conductor\`, or set ORQ_CONDUCTOR_ID to a fixed name no other conductor uses:
  bash:        export ORQ_CONDUCTOR_ID=my-conductor
  PowerShell:  $env:ORQ_CONDUCTOR_ID = "my-conductor"`;
