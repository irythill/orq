// orq agent stop — asks a running child to end. The command only leaves a request (src/stop-request.ts); the run's own
// runner kills the agent and writes .done, so the end-of-run protocol runs once, the same on every OS and terminal.
// Exit 0 = stopped, 1 = nothing to stop (ended, unknown, or its runner is dead), 124 = still pending.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { alive } from "../lock.js";
import { stateDir } from "../paths.js";
import { doneStatus } from "../process.js";
import { clearStop, finalDone, requestStop, stoppedOnRequest } from "../stop-request.js";

export const USAGE = "orq agent stop <unit|prefix> [--json]   stop a running child agent; its uncommitted work stays in the worktree";

const POLL_MS = 200;
const WAIT_MS = () => Number(process.env.ORQ_STOP_WAIT_S ?? 20) * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The normal form always has -t, -d and -o; without them, a leading `stop` is this command and not a prompt file. */
export const isStop = (argv: string[]): boolean => argv[0] === "stop" && !["-t", "-d", "-o"].some((f) => argv.includes(f));

interface Run { unit: string; prefix: string; pid: number; at: string; childPid?: number; status?: string; reason?: string }

interface Result {
  outcome: "stopped" | "pending" | "ended" | "dead" | "starting" | "unknown";
  message: string; prefix?: string; unit?: string; dirty?: boolean; status?: string; reason?: string;
}

const readJson = (f: string): Record<string, unknown> | undefined => {
  try { return JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>; } catch { return undefined; }
};
const agentsDir = () => join(stateDir(), "agents");
/** A prefix with its folder's links resolved, so a relative one matches however the run was launched. */
const canonical = (prefix: string): string => {
  let p = resolve(prefix);
  try { p = join(realpathSync.native(dirname(p)), basename(p)); } catch { /* folder gone */ }
  return process.platform === "win32" ? p.toLowerCase() : p;
};

function readRun(unit: string): Run | undefined {
  const s = readJson(join(agentsDir(), `${unit}.json`));
  return s && typeof s.prefix === "string" ? { ...s, unit, prefix: s.prefix, pid: Number(s.pid), at: String(s.at ?? "") } as Run : undefined;
}

/** The newest run recorded on a prefix. */
function latestRun(prefix: string): Run | undefined {
  const wanted = canonical(prefix);
  let files: string[];
  try { files = readdirSync(agentsDir()).filter((f) => f.endsWith(".json")); } catch { return undefined; }
  return files.map((f) => readRun(f.slice(0, -5))).filter((r): r is Run => r !== undefined && canonical(r.prefix) === wanted)
    .sort((a, b) => b.at.localeCompare(a.at))[0];
}

/** The unit the prefix's files belong to now; undefined when unknown (a review retry moves job.json for a moment). */
const currentUnit = (prefix: string): string | undefined => {
  const unit = readJson(`${prefix}.job.json`)?.unit;
  return typeof unit === "string" ? unit : undefined;
};

const pidOf = (prefix: string): number => { try { return Number(readFileSync(`${prefix}.pid`, "utf8")); } catch { return 0; } };

/** The run on a prefix, waiting out one that was launched but has not recorded its state yet. */
async function runOn(prefix: string, claimHeld: (prefix: string) => boolean, deadline: number): Promise<Run | "starting" | undefined> {
  for (;;) {
    const unit = currentUnit(prefix);
    const starting = claimHeld(prefix) || (unit !== undefined && !readRun(unit) && alive(pidOf(prefix)));
    if (!starting) return latestRun(prefix);
    if (Date.now() > deadline) return "starting";
    await sleep(POLL_MS);
  }
}

const field = (done: string, key: string) => new RegExp(`\\s${key}=(\\S+)`).exec(done)?.[1];

const outcomeOf = (status?: string, reason?: string) => `(status=${status}${reason ? ` reason=${reason}` : ""})`;

function ended(run: Run, done: string, message: string): Result {
  return { outcome: "ended", message, prefix: run.prefix, unit: run.unit, status: doneStatus(done), reason: field(done, "reason") };
}

function deadRunner(run: Run): Result {
  const child = run.childPid && alive(run.childPid) ? ` Its agent may still be running as pid ${run.childPid}: check it and end it by hand.` : "";
  return { outcome: "dead", prefix: run.prefix, unit: run.unit,
    message: `${run.prefix}: its runner (pid ${run.pid}) is gone, so nothing can act on a stop.${child} `
      + `\`orq wait ${run.prefix}\` reports the run as died; then look at the worktree and dispatch again or continue its session with -R.` };
}

/** Why there is nothing to stop, or undefined for a live run. */
function refusal(run: Run): Result | undefined {
  const { prefix, unit } = run;
  if (run.status) return ended(run, `status=${run.status}${run.reason ? ` reason=${run.reason}` : ""}`,
    `${prefix} already ended ${outcomeOf(run.status, run.reason)}: nothing to stop`);
  const now = currentUnit(prefix);
  if (now && now !== unit) return ended(run, "", `${unit} already ended: a newer run (${now}) uses ${prefix}`);
  const done = finalDone(prefix);
  if (done) return ended(run, done, `${prefix} already ended ${outcomeOf(doneStatus(done), field(done, "reason"))}: nothing to stop`
    + (readJson(`${prefix}.job.json`)?.tui && alive(run.pid) ? "; its screen is still open, close it there" : ""));
  return alive(run.pid) ? undefined : deadRunner(run);
}

/** Waits for the requested run to end. "retried": it ended by itself and a review retry took over its prefix. */
async function waitEnd(run: Run, deadline: number): Promise<Result | "retried"> {
  const { prefix, unit } = run;
  for (;;) {
    const live = alive(run.pid), state = readRun(unit); // before .done: a runner writes it, then exits
    if (state?.status && state.reason === "retried") return "retried";
    const done = finalDone(prefix);
    if (done && !stoppedOnRequest(done))
      return ended(run, done, `${prefix} finished by itself before the stop ${outcomeOf(doneStatus(done), field(done, "reason"))}: its result was kept`);
    if (done && (state?.status || !existsSync(`${prefix}.pid`) || !live)) {
      const dirty = field(done, "dirty") === "yes";
      return { outcome: "stopped", prefix, unit, dirty, status: "fail", reason: "stopped",
        message: `stopped ${prefix}${dirty ? "; the worktree has uncommitted changes (left as they are)" : ""}` };
    }
    if (!done && !live) return deadRunner(run);
    if (Date.now() > deadline) return { outcome: "pending", prefix, unit,
      message: `${prefix} has not ended yet: the stop request is still pending (orq wait ${prefix})` };
    await sleep(POLL_MS);
  }
}

async function stop(target: string, claimHeld: (prefix: string) => boolean): Promise<Result> {
  const deadline = Date.now() + WAIT_MS();
  let prefix = resolve(target.replace(/\.(done|out\.md)$/, ""));
  let run: Run | "starting" | undefined = /^herdr-agent-[\w-]+$/.test(target) ? readRun(target) : undefined;
  run ??= await runOn(prefix, claimHeld, deadline);
  for (;;) {
    if (run === "starting") return { outcome: "starting", prefix, message: `${prefix} is still starting: nothing was requested, try again in a moment` };
    if (!run) return { outcome: "unknown", message: `no run known as ${target}: give a run's prefix or its unit (orq board --json lists them)` };
    const refused = refusal(run);
    if (refused) return refused;
    prefix = run.prefix;
    requestStop(prefix, run.unit);
    const result = await waitEnd(run, deadline);
    if (result === "retried" || result.outcome !== "pending") clearStop(prefix, run.unit);
    if (result !== "retried") return result;
    run = await runOn(prefix, claimHeld, deadline);
  }
}

/** `claimHeld`: whether a dispatch or a starting runner holds the prefix's lock. */
export async function agentStop(argv: string[], claimHeld: (prefix: string) => boolean): Promise<number> {
  const json = argv.includes("--json"), rest = argv.filter((a) => a !== "--json");
  if (rest.length === 1 && ["-h", "--help"].includes(rest[0])) { console.log(USAGE); return 0; }
  if (rest.length !== 1 || !rest[0] || rest[0].startsWith("-")) { console.error(USAGE); return 2; }
  const r = await stop(rest[0], claimHeld);
  if (json) console.log(JSON.stringify(r)); else if (r.outcome === "stopped") console.log(r.message); else console.error(r.message);
  return r.outcome === "stopped" ? 0 : r.outcome === "pending" ? 124 : 1;
}
