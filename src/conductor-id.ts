/**
 * Who conducts: the one resolver of a conductor's identity, and the metadata kept next to it in the owner
 * (`.orquestra/<ID>/owner`) and registration (`.orquestra/.conductors/*`) records. Everything here is read from an
 * environment passed in, so `orq conductor` can describe the agent it is about to start with that agent's own.
 *   identity   HERDR_PANE_ID, else ORQ_CONDUCTOR_ID, else the harness's own session; none of them = no identity.
 *              Never `<user>@<host>`: every conductor of a machine would share it.
 *   record     "pane=<id> kind=<herdr|id> account=<a> at=<iso> agent=<a> sid=<harness session> transport=<address>
 *              name=<what the user calls it>": one line, `name` last because it may hold spaces. Records written before
 *              `agent`, `sid` and `transport` existed stay valid; readers get "" for those.
 */
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";

type Env = NodeJS.ProcessEnv;

/** Written for metadata that cannot be told, instead of a guess. */
export const UNKNOWN = "unknown";

/** The variable each harness sets, in the commands it runs, to its own session id. Only documented or verified ones:
 *  Codex's is `CODEX_THREAD_ID_ENV_VAR` in openai/codex, codex-rs/protocol/src/shell_environment.rs. */
const SESSION_VARS: Record<string, string> = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID" };

/** Holds the id `orq conductor` allocated. While ORQ_CONDUCTOR_ID equals it, that id is not a name the user chose. */
const ALLOCATED = "ORQ_CONDUCTOR_ALLOCATED_ID";

export interface ConductorId {
  id: string; // "" = no identity
  kind: "herdr" | "id";
  chosen: string; // ORQ_CONDUCTOR_ID as the user wrote it; "" when unset or allocated by orq
}

/** A value fit for a space-separated record. */
const token = (s: string) => s.trim().replace(/\s+/g, "_");

/** The conductor's agent: the one `orq conductor` started, else the only harness whose session is in the environment.
 *  "" when nothing tells, or when two harnesses are nested and neither can be known to be the inner one. */
function agentOf(env: Env): string {
  if (env.ORQ_CONDUCTOR_AGENT) return env.ORQ_CONDUCTOR_AGENT;
  const seen = Object.keys(SESSION_VARS).filter((a) => env[SESSION_VARS[a]]);
  return seen.length === 1 ? seen[0] : "";
}

/** The session of the conductor's own harness; one inherited from another harness does not count. */
function sessionOf(env: Env, agent: string): string {
  return (Object.hasOwn(SESSION_VARS, agent) && env[SESSION_VARS[agent]]) || "";
}

/** Resolves the conductor's identity from `env`, without calling herdr. */
export function resolveConductor(env: Env = process.env): ConductorId {
  const set = env.ORQ_CONDUCTOR_ID?.trim() ?? "";
  const chosen = set && set !== env[ALLOCATED] ? set : "";
  if (env.HERDR_PANE_ID) return { id: env.HERDR_PANE_ID, kind: "herdr", chosen };
  if (set) return { id: token(set), kind: "id", chosen };
  const agent = agentOf(env), session = sessionOf(env, agent);
  return { id: session ? token(`${agent}-${session}`) : "", kind: "id", chosen };
}

/** Prepares the environment of an agent `orq conductor` starts: an id of its own unless herdr or the user gives one
 *  (one allocated for an outer conductor is replaced), and no session id inherited from the harness it runs inside. */
export function conductorEnv(env: Env): Env {
  const out = { ...env };
  for (const v of Object.values(SESSION_VARS)) delete out[v];
  if (!resolveConductor(out).chosen) { delete out.ORQ_CONDUCTOR_ID; delete out[ALLOCATED]; }
  if (!resolveConductor(out).id) out.ORQ_CONDUCTOR_ID = out[ALLOCATED] = `orq-${randomUUID()}`;
  return out;
}

export interface ConductorMeta { agent: string; account: string; sid: string; transport: string }

/** What is known about the conductor besides its id. `account` is the config folder's name for Claude and the account
 *  given to `orq conductor` for any other agent. `paneAgent` asks herdr what runs in a pane, only when `env` can't tell. */
export function conductorMeta(env: Env = process.env, paneAgent: (pane: string) => string = () => ""): ConductorMeta {
  const agent = agentOf(env) || (env.HERDR_PANE_ID ? paneAgent(env.HERDR_PANE_ID) : "");
  const account = agent === "claude" ? basename(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"))
    : agent && agent === env.ORQ_CONDUCTOR_AGENT ? env.ORQ_CONDUCTOR_ACCOUNT : "";
  return {
    agent: agent || UNKNOWN, account: account || UNKNOWN, sid: sessionOf(env, agent) || UNKNOWN,
    transport: env.HERDR_PANE_ID ? `herdr:${env.HERDR_PANE_ID}` : env.TMUX && env.TMUX_PANE ? `tmux:${env.TMUX_PANE}` : "plain",
  };
}

/** The line stored in an owner or registration file. */
export function conductorRecord(id: string, kind: ConductorId["kind"], meta: ConductorMeta, name = ""): string {
  return `pane=${id} kind=${kind} account=${token(meta.account)} at=${new Date().toISOString()} agent=${token(meta.agent)}`
    + ` sid=${token(meta.sid)} transport=${token(meta.transport)}${name ? ` name=${name.replace(/\s+/g, " ")}` : ""}\n`;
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
