/** Launches agents, tracks their sessions and results, and enforces run and TUI lifecycle limits. */
import { agentSwitch } from "../enabled.js";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, createWriteStream, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeAccounts } from "../accounts.js";
import { AUTO_GO, gateFor, recommendationOf, roundLimits } from "../diagnose.js";
import { hasVerdict } from "../rounds.js";
import { readReviewHead } from "../reviewed.js";
import { missingRefs, refsLine } from "../stats.js";
import { argvModel, baseCommit, commitMessage, isCommitBase, reviewVendorNote, stepIns, stepInNote, useThrowaway, agentDef, agentDisplayName, ALIASES, canNet, unknownModel, expandString, expandTemplate, FORMATS, childMcpOverrides, modeFor, promptOnStdin, type Vars } from "../agents.js";
import { resolveConductor, workerEnv } from "../conductor-id.js";
import { getPath, loadConfig, type Obj } from "../config.js";
import { writeAtomic } from "../fsutil.js";
import { freshScreenResume, ownedClaudePaths, seedClaudeTrust } from "../claude-trust.js";
import { decodeLevelSuggestion, levelJobFields, type PickClassification } from "../classifier.js";
import { alive } from "../lock.js";
import { agyToken, claudeQuota, humanReset, learnExhausted } from "../quota.js";
import { carrySession, guardFor, type QuotaGuard, watchQuota } from "../quota-guard.js";
import { EFFORTS, headroomFor, limitsFor, modelFor } from "../pick.js";
import { PICK_ROLES, roleFromPrefix, type PickRole } from "../roles.js";
import { type Budget, budgetFor, claudeTranscript, feed, judge, kfmt, lastContext, type Meter, meterLine, newMeter, newScope, progress, readMeter, snapshot, tailLines, transcriptTurns } from "../run-guard.js";
import { homedir } from "node:os";
import { spawnSync } from "../spawn.js";
import { stateDir, workspaceOfPrefix } from "../paths.js";
import { doneField, encodeDeniedCommands, heapMB, killedRc, killTree, memKillField, memKillText, processTableAsync, pwdEnv, readableDeniedField, type MemMode, parsePriority, parseSize, type Priority, resolveCommand, resolveMode, runCapped, viaCmdExe, withHeap } from "../process.js";
import { idleFor, treeCpuTicks, type CpuBase } from "../cpu.js";
import { closeOwnTab, detectHost, type Host, launch, screenOpen, shq, terminalTitle, typeInto } from "../terminal.js";
import { ackPrefix, isLoud, issueOf } from "../notice.js";
import { dropWorktree, notify } from "../testrun.js";
import { depsMismatch, installLocalDeps } from "../deps-check.js";
import { conductorIdentity, dispatchAsOwner, dispatchRefusal, NOT_OWNER, renewConductor } from "./claim.js";
import { ackIssue, persistDone, persistProgress, supersedeProgress, supersedeTentativeDone, writeDone } from "../inbox.js";
import { formatDoneLine } from "./wait.js";
import { agentStop, isStop } from "./agent-stop.js";
import { clearStop, finalDone, stopRequested } from "../stop-request.js";
import { createProgressRecorder, createTuiEvidence, type EvidenceCandidate, fileTime, formatProgressWarn, latestActivity, logActivity,
  normalizeProgressScreen, progressPolicy, progressStep, transcriptEvidence, transcriptPath,
  type ProgressPolicy, type ProgressState, type ProgressWatchState } from "../progress.js";
export { normalizeProgressScreen } from "../progress.js";

export const USAGE = "orq agent -a <agent> -t <title> -d <dir> -o <prefix> [-g group] [-m model] [-e effort] [-c account] [-i file]... [-b base [--base-branch <branch>]] [-r] [-R session [-F [-F]] [--reason review|verify|unblock|external]] [--fresh <reason>] [-T] [--net] [--role <role>] [--level <level>] [--impl-agent <a>|--impl-vendor <v>] [--classification <pick metadata>] [--deps-mismatch ignore|install] -- <prompt.md>   run a child agent";

/** Why a follow-up (-R) runs: only `review` (fixing a reviewer's findings) counts towards policy.max_rounds. */
export const ROUND_REASONS = ["review", "verify", "unblock", "external"];

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
const PF = ".herdr-agent-prompt.md"; // prompt_in_dir file name (kept from herdr-agent)

export interface Job {
  agent: string; title: string; repo: string; dir: string; prefix: string; prompt: string; argv: string[];
  env: Record<string, string>; unset: string[]; stdin: boolean; format: string; answer: string;
  session?: string; fromLog?: string; parent: string; host: Host; unit: string; cap?: number; swap?: number;
  mode: MemMode; priority?: Priority; throwaway: boolean; promptInDir: boolean; closeAfter: number; keep: boolean; tui?: boolean;
  okExit?: number[]; filter?: string; noReview?: string; idleCloseMin?: number; ro?: boolean; review?: boolean; reviewHead?: string;
  tuiStartTimeoutMin?: number;
  orqCommits?: boolean; orqFetches?: boolean; scopeNote?: string; tuiBusy?: string; noHookGraceS?: number; subagentWaitMin?: number;
  quotaGuard?: QuotaGuard; budget?: Budget; retry?: Retry; role?: PickRole; model?: string; effort?: string; claim?: string;
  priorTurns?: number; // -R only: turns the session already had before this run (followUpWarnings' reading), added to this run's own turns
  progress?: ProgressPolicy; // policy.progress, read once at launch (src/progress.ts)
  level?: string; suggestedLevel?: string; suggestedLevelReason?: string; classifierAgent?: string; classifierModel?: string;
  account?: string; // the -c account the child actually runs on, whatever the agent (quotaGuard only applies to Claude, and only with policy.quota_guard on)
  fresh?: string;
  owner: string; // conductorIdentity().me recorded when this run was launched (src/inbox.ts); an automatic review retry keeps it
  token: string; // per-run id for the inbox's deterministic event id: a relaunch or -R continuation always gets a fresh one
}

/** How a failed review is redone: the pick inputs, the launch arguments without the agent's, who already failed. */
interface Retry { cwd: string; pick: string[]; argv: string[]; tried: string[]; left: number; conductor?: string }

/** The launch arguments without the ones a pick decides (agent, model, effort, account and the pick's own context). */
export function relaunchArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") { out.push(...argv.slice(i)); break; }
    if (["-a", "-m", "-e", "-c", "--impl-agent", "--impl-vendor", "--level"].includes(argv[i])) i++;
    else out.push(argv[i]);
  }
  return out;
}

/** The retry state a relaunched review inherits (ORQ_REVIEW_RETRY, set by the runner that relaunched it). */
function inheritedRetry(): { tried: string[]; left: number } | undefined {
  try {
    const r = JSON.parse(process.env.ORQ_REVIEW_RETRY ?? "") as { tried?: unknown; left?: unknown };
    return Array.isArray(r.tried) && typeof r.left === "number" ? { tried: r.tried.map(String), left: r.left } : undefined;
  } catch { return undefined; }
}

/** This run's owner (src/inbox.ts): the conductor launching it, except an automatic review retry (retryReview,
 *  below), a detached relaunch whose own conductorIdentity() would be meaningless — it keeps ORQ_REVIEW_RETRY_OWNER,
 *  the identity of the run it replaces. "" (no identity) leaves the run's events unaddressed (src/inbox.ts). It is also
 *  the caller whose ownership of the issue is checked: a retry doesn't start once the issue changed hands. */
const runOwner = (): string => process.env.ORQ_REVIEW_RETRY_OWNER ?? resolveConductor().id;

/** Starting work on prefix `O` again: ack this conductor's already-consumed inbox events for its issue (never
 *  unconsumed ones — an unread failure from another front must stay). A no-op outside the issue flow. */
function ackInboxForPrefix(O: string): void {
  const ws = workspaceOfPrefix(O), issue = ws ? issueOf(O.replace(/\\/g, "/")) : undefined;
  if (ws && issue) ackIssue(ws, issue, conductorIdentity().me);
  supersedeProgress(O); // a new turn starts: this prefix's old progress (quiet/blocked/every) events are stale
}

const git = (dir: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** Finds the most recently finished write job for the same real worktree across issue and ad hoc output folders. */
function finishedWriteForWorktree(workspace: string | undefined, repo: string, current: string): string | undefined {
  let target: string;
  try { target = realpathSync(repo); } catch { return undefined; }
  const root = join(workspace || process.cwd(), ".orquestra");
  let best: { session: string; at: number } | undefined;
  const visit = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    for (const name of names) {
      if (!name.endsWith(".id")) continue;
      const prefix = join(dir, name.slice(0, -3));
      if (resolve(prefix) === resolve(current) || !names.has(`${name.slice(0, -3)}.job.json`) || !names.has(`${name.slice(0, -3)}.done`)) continue;
      try {
        const job = JSON.parse(readFileSync(`${prefix}.job.json`, "utf8")) as Job;
        if (job.ro || !job.dir || realpathSync(job.dir) !== target) continue;
        const session = readFileSync(`${prefix}.id`, "utf8").trim() || job.session;
        const at = statSync(`${prefix}.done`).mtimeMs;
        if (session && (!best || at > best.at)) best = { session, at };
      } catch { /* incomplete or stale output files */ }
    }
    for (const entry of entries) if (entry.isDirectory()) visit(join(dir, entry.name));
  };
  visit(root);
  return best?.session;
}

/** Adds the explicit fresh-front reason to the run's completion record. */
function freshDone(j: Job): string {
  return j.fresh ? ` fresh=${encodeURIComponent(j.fresh)}` : "";
}

export async function agent(argv: string[]): Promise<number> {
  if (argv[0] === "--run") return runJob(argv[1]);
  if (argv[0] === "on" || argv[0] === "off") return agentSwitch(argv);
  if (isStop(argv)) return agentStop(argv.slice(1), claimHeld);
  if (argv[0] === "--turn") return turn(argv[1], argv[2], argv.slice(3));
  const held: { prefix?: string; claim?: Claim } = {};
  let rc = 1;
  try { rc = await dispatch(argv, held); }
  finally { if (rc !== 0 && held.claim) releaseClaim(held.prefix!, held.claim.token); }
  return rc;
}

/** The launcher. A started run leaves its claim on the prefix (`held`) for its runner to release; any other end releases it. */
async function dispatch(argv: string[], held: { prefix?: string; claim?: Claim }): Promise<number> {
  let a = process.env.AGENT || "", g = "", t = "", d = "", o = "", model = "", effort = "", acc = "", resume = "", base = "", baseBranch = "";
  let ro = false, tui = false, net = false, force = 0, prompt: string | undefined, reason = "review", fresh = "", level = "", role = "", implAgent = "", implVendor = "";
  let depsMismatchMode = "";
  let classification: PickClassification | undefined;
  const inc: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i], v = () => argv[++i] ?? "";
    if (x === "--") { prompt = argv[i + 1]; break; }
    if (x === "-a") a = v(); else if (x === "-g") g = v(); else if (x === "-t") t = v(); else if (x === "-d") d = v();
    else if (x === "-o") o = v(); else if (x === "-m") model = v(); else if (x === "-e") effort = v();
    else if (x === "-c") acc = v(); else if (x === "-i") inc.push(resolve(v())); else if (x === "-R") resume = v();
    else if (x === "-b") base = v(); else if (x === "-p") v(); else if (x === "-r") ro = true; else if (x === "-T") tui = true; else if (x === "--net") net = true; else if (x === "-F") force++;
    else if (x === "--reason") reason = v(); else if (x === "--level") level = v(); else if (x === "--role") role = v(); else if (x === "--base-branch") baseBranch = v();
    else if (x === "--fresh") fresh = v().replace(/\s+/g, " ").trim();
    else if (x === "--impl-agent") implAgent = v(); else if (x === "--impl-vendor") implVendor = v();
    else if (x === "--classification") classification = decodeLevelSuggestion(v());
    else if (x === "--deps-mismatch") depsMismatchMode = v();
    else if (!x.startsWith("-") && prompt === undefined) prompt = x;
    else { console.error(USAGE); return 2; }
  }
  if (!prompt) { console.error("give the prompt file"); return 2; }
  if (!ROUND_REASONS.includes(reason)) { console.error(`--reason must be one of ${ROUND_REASONS.join("|")}`); return 2; }
  if (role && !(PICK_ROLES as readonly string[]).includes(role)) { console.error(`--role must be one of ${PICK_ROLES.join("|")}`); return 2; }
  if (depsMismatchMode && !["ignore", "install"].includes(depsMismatchMode)) {
    console.error("--deps-mismatch must be ignore or install"); return 2;
  }
  if (reason !== "review" && !resume) { console.error("--reason only applies to a follow-up (-R)"); return 2; }
  if (fresh && (ro || resume)) { console.error("--fresh only applies to a new write run"); return 2; }
  if (argv.includes("--fresh") && !fresh) { console.error("--fresh needs a reason"); return 2; }
  for (const [f, val] of [["t", t], ["d", d], ["o", o]]) if (!val) { console.error(`${"missing"} -${f}`); return 2; }
  // No default agent: an empty $(orq pick ...) means no candidate, and must not start anything.
  if (!a) { console.error("missing -a (if it came from orq pick, it found no candidate): nothing started"); return 2; }
  a = ALIASES[a] ?? a;
  const { cfg } = loadConfig();
  renewConductor(cfg._workspace as string | undefined); // best effort: keeps this conductor's lease fresh on every launch
  if (process.env.ORQ_CONDUCTOR_AGENT) cfg._conductorAgent = process.env.ORQ_CONDUCTOR_AGENT;
  if (process.env.ORQ_CONDUCTOR_ACCOUNT && process.env.ORQ_CONDUCTOR_ACCOUNT !== "default")
    cfg._conductorAccount = process.env.ORQ_CONDUCTOR_ACCOUNT;
  const def = agentDef(cfg, a);
  const runRole = (role || roleOf(basename(o), ro, Boolean(resume))) as PickRole;
  // No -m: the model configured for the role (what orq pick would give), else the CLI's default.
  if (!model) {
    const conf = modelFor(((cfg.agents ?? {}) as Record<string, Obj>)[a] ?? {}, runRole, level || "default");
    if (conf?.[0]) { model = conf[0]; effort ||= conf[1] ?? ""; }
  }
  if (!ro && def.write === false) { console.error(`${a} only runs read only (-r)`); return 2; }
  if (net && !canNet(def)) {
    console.error(`--net: ${a} has no network and no way to turn it on (agents.${a}.net): pick another agent (orq pick ... --net). Nothing started.`);
    return 2;
  }
  const badModel = unknownModel(a, def, model);
  if (badModel) { console.error(badModel); return 2; }
  if (acc && !def.accounts) { console.error(`-c only applies to agents with Claude accounts (claude)`); return 2; }
  const mach = (cfg.machine ?? {}) as Obj;
  const closeAfter = Number(process.env.HERDR_CLOSE_DELAY ?? mach.close_tab_after ?? 20);
  const host = detectHost(cfg);
  // Screen by default (machine.tui, HERDR_AGENT_TUI=1) only where it can be: a terminal host and an agent with a screen.
  if (!tui && (process.env.HERDR_AGENT_TUI === "1" || mach.tui === true) && host !== "plain" && def.tui && (!resume || def.tui_resume)) tui = true;
  if (tui && !def.tui) { console.error(`-T: ${a} has no screen mode (agents.${a}.tui)`); return 2; }
  if (resume && !tui && !def.resume) { console.error(`${a} has no resume template (agents.${a}.resume)`); return 2; }
  if (tui && resume && !def.tui_resume) { console.error(`-T -R: ${a} has no tui_resume template`); return 2; }
  if (tui && host === "plain") {
    console.error("-T shows the agent's own screen: it needs herdr or tmux (run inside one, or set ORQ_TERMINAL)");
    return 2;
  }
  const repo = resolve(d), O = resolve(o);
  // Another conductor's issue: refused before anything is touched. The check that counts is dispatchAsOwner's, below,
  // together with the writes: every file of the prefix is prepared in `files` and only written there.
  const me = runOwner(), notOurs = dispatchRefusal(O, me);
  if (notOurs) { console.error(notOurs); return NOT_OWNER; }
  const files = new Map<string, string>();
  const textOf = (f: string) => files.get(f) ?? readFileSync(f, "utf8");
  // A live run on this prefix owns its files: a second agent on the same files (and its .done) is how a false DONE happens.
  // Only a -T -R follow-up typed into that run's own open screen may reuse it.
  // The check runs under an exclusive claim on the prefix, so two dispatches racing on it can't both pass.
  held.prefix = O; held.claim = claimPrefix(O);
  if (!held.claim) {
    console.error(`${basename(O)} is being started by another orq agent right now: wait for it (orq wait ${O}) or use another prefix. Nothing started.`);
    return 3;
  }
  let open = "", pid = 0;
  try { open = readFileSync(`${O}.pane`, "utf8").trim(); } catch { /* first run */ }
  try { pid = Number(readFileSync(`${O}.pid`, "utf8")); } catch { /* none or ended */ }
  const typed = tui && resume && alive(pid) && screenOpen(open);
  if (!typed && runLive(O, pid)) {
    console.error(`${basename(O)} still has a live run (${pid ? `pid ${pid}` : "unit active"}): wait for it (orq wait ${O}) or stop it, or use another prefix. Nothing started.`);
    return 3;
  }
  if (!ro && !resume && !fresh) {
    const previous = finishedWriteForWorktree(cfg._workspace as string | undefined, repo, O);
    if (previous) {
      console.error(`${basename(O)} was refused: this worktree already has finished write session ${previous}. Resume it with -R ${previous}, or start a new front with --fresh "<reason>". Nothing started.`);
      return 2;
    }
  }
  const sibling = !resume ? liveSiblingReview(O) : undefined;
  if (sibling) {
    console.error(`${sibling} is still reviewing the same repo: wait for it (orq wait ${join(dirname(O), sibling)}) or stop it before starting ${basename(O)}. Nothing started.`);
    return 3;
  }
  if (tui && resume && !typed) {
    const holder = await waitForSessionHolder(O, resume, closeAfter);
    if (holder) {
      const other = basename(holder.prefix);
      console.error(`session ${resume} is still open on ${other}: wait for it with orq wait ${holder.prefix}, then retry, or follow up on that prefix with -o ${holder.prefix}. Nothing started.`);
      return 3;
    }
  }
  // Count rounds per session, independent of the prefix; only review follow-ups count toward the limit.
  let countRound: (() => void) | undefined;
  if (resume) {
    const lf = join(dirname(O), `.rounds-${resume}.log`);
    // A fix round reuses the prefix, so this round's effort must be read now, before it overwrites <prefix>.job.json
    // below (orq stats #272: an "escalated" round is one whose effort actually went up from the round it followed,
    // not just any follow-up — a fix at the same effort, or already at the cap, does not escalate).
    let prevEffort = "";
    try { prevEffort = (JSON.parse(readFileSync(`${O}.job.json`, "utf8")) as { effort?: string }).effort ?? ""; } catch { /* no prior job file */ }
    // Only a rejected-review follow-up counts: a verify/unblock/external resume at a higher effort isn't the
    // escalation the metric is about.
    const escalated = reason === "review" && EFFORTS.indexOf(prevEffort) >= 0 && EFFORTS.indexOf(effort) > EFFORTS.indexOf(prevEffort);
    const logRound = () => { mkdirSync(dirname(O), { recursive: true });
      appendFileSync(lf, `${new Date().toISOString()} ${reason} ${basename(O)}${escalated ? " escalated" : ""}\n`); };
    countRound = logRound;
  }
  if (resume && reason === "review") {
    const pol = (cfg.policy ?? {}) as Obj, cf = join(dirname(O), `.rounds-${resume}`);
    const { max, auto, hard } = roundLimits(pol);
    let n = 0;
    try { n = Number(readFileSync(cf, "utf8")) || 0; } catch { /* first follow-up */ }
    if (n >= max && !force) {
      console.error(auto
        ? `round limit: session ${resume} already had ${n} follow-up(s) (policy.max_rounds = ${max}). Run \`orq rounds <ID> --diagnose\` (policy.on_max_rounds = "diagnose": no need to ask): follow its RECOMMENDATION (continue, refix, change-reviewer → repeat with -F).`
        : `round limit: session ${resume} already had ${n} follow-up(s) (policy.max_rounds = ${max}). Stop and tell the user; with their OK, run \`orq rounds <ID> --diagnose\`, then repeat with -F.`);
      return 4;
    }
    if (auto && n >= hard && force === 1) {
      console.error(`hard round limit: session ${resume} already had ${n} follow-up(s) (policy.max_rounds_hard = ${hard}). Stop and tell the user; only they can go past it (-F -F).`);
      return 4;
    }
    // -F past the limit also needs the watchdog's diagnosis of this round count (-F -F skips it: the user's own call).
    if (n >= max && force === 1 && basename(dirname(dirname(O))) === ".orquestra") {
      const g = gateFor(dirname(O)), id = basename(dirname(O));
      if (g.verdict !== "ok") {
        console.error(`no current diagnosis: ${g.verdict === "stale" ? `diagnosis-${g.rounds}.md is older than the latest fix/review` : `diagnosis-${g.rounds}.md does not exist`}. Run \`orq rounds ${id} --diagnose\` first, read it, and ask the user. -F -F skips this check.`);
        return 4;
      }
      const rec = recommendationOf(dirname(O), g.rounds);
      if (auto && !AUTO_GO.includes(rec ?? "")) {
        console.error(`diagnosis-${g.rounds}.md recommends ${rec ?? "nothing"}: no fix round on your own (policy.on_max_rounds = "diagnose" goes on alone only on ${AUTO_GO.join(", ")}). Follow the recommendation or tell the user; -F -F only if the user says so.`);
        return 4;
      }
    }
    const logRound = countRound!;
    countRound = () => { logRound(); writeFileSync(cf, String(n + 1)); };
  }
  let P = resolve(prompt);
  if (!existsSync(repo)) { console.error(`no folder ${repo}`); return 2; }
  if (!existsSync(P)) { console.error(`no prompt file ${P}`); return 2; }
  // A write run into a worktree whose linked node_modules doesn't match its own lockfile would silently run
  // with the wrong dependencies; a read-only review never writes, so it's never at risk.
  if (!ro) {
    const mismatch = depsMismatch(repo);
    if (mismatch && depsMismatchMode === "install") {
      console.log(`[orq agent] ${mismatch.file}: ${"installing dependencies locally in"} ${basename(repo)} (--deps-mismatch install)...`);
      const { cmd, status } = installLocalDeps(repo);
      if (status !== 0) { console.error(`${cmd.join(" ")}: exit ${status}`); return 1; }
    } else if (mismatch && depsMismatchMode !== "ignore") {
      console.error(mismatch.message);
      return 3;
    }
  }
  mkdirSync(dirname(O), { recursive: true });
  const budget = budgetFor((cfg.policy ?? {}) as Obj, ro ? "review" : "impl", level || undefined);
  let priorTurns: number | undefined;
  if (resume && budget) {
    for (const w of followUpWarnings(O, P, resume, budget)) console.error(`[orq agent] ${w}`);
    priorTurns = priorSessionTurns(O, resume);
  }
  // -b <base>: attaches `git diff origin/<base>...HEAD` (review without running git; required for Antigravity).
  // A base with no origin/<base> but naming a commit (a fix round's round-<n>.sha) attaches `<base>..HEAD`: only that round's delta.
  // An agent that can't review a commit base (agents.<name>.base_commit) gets the branch base instead: the whole branch.
  const reviewRun = ro && /^review/i.test(basename(O));
  const reviewHead = reviewRun ? git(repo, "rev-parse", "HEAD") : undefined;
  let scopeNote = "";
  if (base && !baseCommit(def) && isCommitBase(repo, base)) {
    const branch = baseBranch?.replace(/^origin\//, "") || git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "");
    if (!branch) {
      console.error(`${a} can't review -b ${base} (a commit) and no branch base is known: pass --base-branch <branch>`);
      return 2;
    }
    scopeNote = `${a} can't review a commit base (agents.${a}.base_commit = false): reviewing against origin/${branch} instead. The review covers the whole branch, not just the round delta.`;
    console.log(`[orq agent] ${scopeNote}`);
    base = branch;
  }
  if (base) {
    const head = reviewHead ?? "HEAD";
    const range = isCommitBase(repo, base) ? `${base}..${head}` : `origin/${base}...${head}`;
    const r = spawnSync("git", ["-C", repo, "diff", range], { encoding: "utf8", maxBuffer: 1 << 30 });
    if (r.status !== 0) { console.error(`could not build the diff ${range}`); return 2; }
    files.set(`${O}.diff`, r.stdout); inc.push(`${O}.diff`);
  }
  const steps = stepIns(def, ro, git(repo, "rev-parse", "--git-dir") !== undefined, net);
  const note = stepInNote(steps) + (reviewRun && base ? reviewVendorNote(a) : "");
  if (inc.length || note) {
    let text = readFileSync(P, "utf8") + note;
    for (const f of inc) text += `\n--- ${basename(f)} ---\n${textOf(f)}\n--- end of ${basename(f)} ---\n`;
    files.set(`${O}.prompt.md`, text); P = `${O}.prompt.md`;
  }
  if (tui && a === "claude" && acc && resume) {
    const requestedSession = resume as string;
    const accounts = claudeAccounts(), target = accounts.find((candidate) => candidate.name === acc);
    const hasSession = (configDir: string) => { const transcript = claudeTranscript(configDir, requestedSession); return Boolean(transcript && existsSync(transcript)); };
    const source = target && !hasSession(target.dir) ? accounts.find((candidate) => candidate.name !== acc && hasSession(candidate.dir)) : undefined;
    if (source && freshScreenResume(tui, source.name, acc)) {
      const old = resume;
      resume = "";
      const workspace = cfg._workspace as string | undefined;
      const context = workspace ? join(resolve(workspace), ".orquestra", basename(dirname(O))) : resolve(dirname(O));
      files.set(P, `${textOf(P)}\n\nThe requested session ${old} belongs to Claude account ${source.name}, so this is a fresh session on account ${acc}. Continue the work from ${context}; inspect its current files and status first.\n`);
      console.log(`[orq agent] session ${old} belongs to account ${source.name}; starting a fresh screen session on ${acc} from ${context}`);
    }
  }
  // -T -R with the screen still open: the follow-up is typed into it (its runner, and .pid, carry on). Open = the agent
  // is still running there, not just the pane: after it exits the pane may hold a shell, which must never get the text.
  if (typed) {
    // Never removes the lock itself (it isn't the runner): waits a little for a Stop hook still writing .waiting/
    // .done, then goes on regardless, releasing again before typing into the screen. Taken before the claims lock,
    // which must never be held while waiting for another one.
    const typedLocked = acquireTurnLock(O, 5_000);
    let allowed = false;
    try {
      allowed = await dispatchAsOwner(O, me, () => {
        if (finalDone(O)) rmSync(`${O}.stop`, { force: true }); // it was for the finished turn, not for this follow-up
        for (const s of [".done", ".out.md", ".out.md.prev", ".resumes", ".waiting"]) rmSync(O + s, { force: true });
        for (const [f, text] of files) writeFileSync(f, text);
        if (reviewRun) recordReviewHead(O, reviewHead);
        try { utimesSync(`${O}.run.sh`, new Date(), new Date()); } catch { /* none */ } // stats: this round starts now
        // This continuation ends with its own turn: a fresh owner/token so it gets its own inbox event, addressed
        // to whoever is conducting now (not necessarily who launched the run this screen started from).
        try {
          const cur = JSON.parse(readFileSync(`${O}.job.json`, "utf8")) as Job;
          writeAtomic(`${O}.job.json`, JSON.stringify({ ...cur, owner: me, token: randomUUID() }, null, 1));
        } catch { /* best effort: the next turn is then addressed to the previous owner/token */ }
      });
    } finally { if (typedLocked) releaseTurnLock(O); }
    if (!allowed) return NOT_OWNER;
    ackPrefix(O); // a follow-up on the issue: its failure notices were seen
    ackInboxForPrefix(O);
    countRound?.();
    typeInto(open, textOf(P));
    releaseClaim(O, held.claim.token);
    console.log(`[orq agent] ${t} → ${open} ${"(follow-up typed into the open screen)"}`);
    return 0;
  }
  const throwaway = useThrowaway(def, ro, Boolean(resume), git(repo, "rev-parse", "--git-dir") !== undefined);
  const dir = throwaway ? `${repo}.review-${process.pid}` : repo;
  const gd = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const wg = git(repo, "rev-parse", "--absolute-git-dir");
  const roots = gd && wg ? [...new Set([wg, `${gd}/objects`, `${gd}/refs`, `${gd}/logs`])].sort() : [];
  let nm = "";
  try { nm = realpathSync(join(repo, "node_modules")); } catch { /* none */ }
  const session = resume || (def.session === "uuid" ? randomUUID() : "");
  const tpl = tui ? (resume ? def.tui_resume! : def.tui!) : resume ? def.resume! : def.run;
  // End of turn (-T): the agent runs `orq agent --turn <job> <kind>`; Claude gets it as a Stop hook, Codex as notify,
  // OpenCode through a plugin orq writes next to the job.
  const hook = [process.execPath, CLI, "agent", "--turn", `${O}.job.json`, def.turn_hook ?? "text"];
  // OpenCode v2 drops a partial MCP entry without a word: each one turned off needs its type and command too.
  const mcpOverrides = childMcpOverrides(a, cfg);
  const ocCfg: Obj = {
    mcp: mcpOverrides.opencode,
    permission: { bash: "allow", question: "deny", webfetch: "deny",
      external_directory: { "*": "deny", ...(gd ? { [`${gd}/*`]: "allow" } : {}), "/tmp/*": "allow", ...(nm ? { [`${nm}/*`]: "allow" } : {}) },
      edit: ro ? "deny" : "allow" },
  };
  if (tui && def.turn_hook === "opencode") {
    files.set(join(`${O}.opencode`, "index.js"), opencodePlugin(O, hook)); // a v2 plugin is a folder with index.js
    ocCfg.plugin = [`${O}.opencode`];
    if (model && model !== "auto") ocCfg.model = model; // the screen has no -m
  }
  const vars: Vars = {
    prompt: P, prompt_text: tpl.includes("{prompt_text}") ? textOf(P) : "",
    prompt_hint: `Read the file ${PF} (in the current folder, with your file-reading tool): it holds your complete instructions for this task. Follow them. ${PF} is not part of the code: don't review or edit it.`,
    prefix: O, out: `${O}.out.md`, dir, repo, base, title: t, model: model === "auto" ? "" : model, effort, session,
    gitdir: gd ?? "", gitroots: roots, gitroots_json: JSON.stringify(roots), mode: [], opencode_config: JSON.stringify(ocCfg),
    codex_mcp: "__ORQ_CODEX_MCP__", copilot_mcp: "__ORQ_COPILOT_MCP__",
    hook_cmd: hook.map(shq).join(" "), hook_json: JSON.stringify(hook),
    hook_settings: JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: hook.map(shq).join(" ") }] }] } }),
  };
  const agentMode = modeFor(ro, tui, a, def.readonly || "", typeof def.write === "string" ? def.write : "");
  vars.mode = expandTemplate(agentMode, vars);
  vars.net = net && def.net ? expandTemplate(def.net, vars) : [];
  const cmd = expandTemplate(tpl, vars);
  for (const [placeholder, args] of [["__ORQ_CODEX_MCP__", mcpOverrides.codex], ["__ORQ_COPILOT_MCP__", mcpOverrides.copilot]] as const) {
    const i = cmd.indexOf(placeholder);
    if (i >= 0) cmd.splice(i, 1, ...args);
  }
  if (!tpl.includes("{mode}") && !resume && !tui) cmd.push(...(vars.mode as string[]));
  if (!tpl.includes("{net}")) cmd.push(...(vars.net as string[]));
  const env: Record<string, string> = {};
  for (const [k, val] of Object.entries(def.env ?? {})) env[k] = expandString(String(val), vars);
  // A prompt passed as an argument ({prompt_text}: the screens and users' own templates) can be over what the OS takes:
  // refuse now, not with E2BIG in the tab.
  const found = process.platform === "win32" ? resolveCommand(cmd[0], childEnv({ env, unset: def.unset_env ?? [], parent: process.env.HERDR_PANE_ID ?? "" }), dir) : undefined;
  const tooBig = argvTooBig(cmd, process.platform, found && extname(found));
  if (tooBig) {
    console.error(`prompt too big for ${a}: ${tooBig}. Attach less with -i (e.g. only the round's diff; the agent can run git diff itself) or use an agent that reads the prompt from stdin or a file. Nothing started.`);
    return 2;
  }
  let quotaGuard: QuotaGuard | undefined;
  if (acc) {
    const ac = claudeAccounts().find((x) => x.name === acc);
    if (!ac) { console.error(`account '${acc}' does not exist`); return 2; }
    env.CLAUDE_CONFIG_DIR = ac.dir;
    // Headless Claude can carry a session between accounts; interactive Claude starts fresh above.
    if (resume && !tui) {
      const from = carrySession(claudeAccounts(), acc, resume);
      if (from) console.log(`[orq agent] session ${resume} copied from account ${from} to ${acc}`);
    }
    // Stop the run once the account reaches the pick limits (policy.quota_guard = false turns it off); the same
    // headroom orq pick used to choose this account (agents.<a>.headroom, else the conductor's own, scoped to it).
    if (getPath(cfg, "policy.quota_guard") !== false)
      quotaGuard = guardFor(ac, limitsFor((cfg.policy ?? {}) as Obj, "high"), headroomFor(cfg, a, acc));
  }
  if (tui && a === "claude") {
    const configDir = env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    seedClaudeTrust(configDir, ownedClaudePaths(cfg._workspace as string | undefined, repo));
  }
  const unit = `herdr-agent-${Math.floor(Date.now() / 1000)}-${process.pid}`; // herdr-board lists herdr-agent-* scopes
  const prior = inheritedRetry();
  const retries = prior ? prior.left : Number(getPath(cfg, "policy.review_retry") ?? 1);
  const retry: Retry | undefined = ro && /^review/i.test(basename(O)) && !tui && !resume && retries > 0 && (implAgent || implVendor)
    ? { cwd: process.cwd(), argv: relaunchArgs(argv), tried: [...(prior?.tried ?? []), a], left: retries,
      pick: ["review", "--level", level || "medium", ...(implAgent ? ["--impl-agent", implAgent] : ["--impl-vendor", implVendor]), ...(net ? ["--net"] : [])],
      ...(process.env.ORQ_CONDUCTOR_AGENT ? { conductor: process.env.ORQ_CONDUCTOR_AGENT } : {}) }
    : undefined;
  const job: Job = {
    agent: a, title: t, repo, dir, prefix: O, prompt: P, argv: cmd, env, unset: def.unset_env ?? [], stdin: !tui && promptOnStdin(cfg, a, tpl),
    format: def.format ?? "text", answer: def.answer ?? "stdout", session: session || undefined,
    fromLog: typeof def.session === "object" ? def.session.from_log : undefined, parent: process.env.HERDR_PANE_ID ?? "",
    host, unit, cap: parseSize(def.mem_max ?? (mach.agent_mem_max as string | undefined) ?? "off"),
    swap: parseSize(mach.agent_swap_max as string | undefined), mode: (mach.mem_enforce as MemMode | undefined) ?? "auto",
    priority: parsePriority(mach.agent_priority),
    throwaway, promptInDir: Boolean(def.prompt_in_dir), closeAfter,
    keep: process.env.HERDR_KEEP_TAB === "1" || process.env.ORQ_KEEP_TAB === "1" || closeAfter <= 0, tui,
    okExit: def.ok_exit, filter: def.filter, noReview: def.no_review, ro, orqCommits: steps.commit, orqFetches: steps.fetch, scopeNote,
    // A review (-r, prefix review*) must end with a verdict; policy.review_verdict = false turns the check off.
    review: reviewRun && getPath(cfg, "policy.review_verdict") !== false, reviewHead,
    idleCloseMin: tui ? Number(mach.tui_idle_close_min ?? 30) : undefined,
    tuiStartTimeoutMin: tui ? Number(mach.tui_start_timeout_min ?? 10) : undefined,
    tuiBusy: tui ? def.tui_busy : undefined, noHookGraceS: tui ? def.no_hook_grace : undefined,
    subagentWaitMin: tui ? def.subagent_wait_min : undefined, quotaGuard, budget, retry,
    role: runRole, model: model === "auto" ? undefined : model || undefined, effort: effort || undefined, claim: held.claim.token,
    progress: progressPolicy(cfg),
    ...levelJobFields(level, classification),
    account: acc || undefined, fresh: fresh || undefined, owner: me, token: randomUUID(), priorTurns,
  };
  const allowed = await dispatchAsOwner(O, me, () => {
    for (const s of [".done", ".out.md", ".out.md.prev", ".pid", ".resumes", ".waiting", ".stop"]) rmSync(O + s, { force: true });
    if (staleTurnLock(O)) rmSync(`${O}.turn.lock`, { force: true }); // a live one belongs to a run still finishing up
    if (reviewRun) recordReviewHead(O, reviewHead);
    // .id is the session this prefix's screen answers for (`--turn codex` drops other threads): an id left by an earlier
    // run on the prefix (another agent, another session) would drop every turn of this one.
    if (resume) writeFileSync(`${O}.id`, `${resume}\n`);
    else rmSync(`${O}.id`, { force: true });
    for (const [f, text] of files) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
    writeAtomic(`${O}.job.json`, JSON.stringify(job, null, 1));
    // Readable copy of the command (also what orq stats and herdr-board read).
    writeFileSync(`${O}.run.sh`, `#!/usr/bin/env bash\n# orq agent (generated; the run itself is \`orq agent --run ${O}.job.json\`) --unit=${unit} \n` +
      `cd ${shq(dir)}\n${Object.entries(env).map(([k, val]) => `${k}=${shq(val)} `).join("")}${cmd.map(shq).join(" ")}${job.stdin ? ` < ${shq(P)}` : ""}\n`);
  });
  if (!allowed) return NOT_OWNER;
  countRound?.();
  ackPrefix(O); // starting work on the issue again: its failure notices were seen
  ackInboxForPrefix(O);
  const where = launch(host, { group: g || "agents", title: childTerminalTitle(cfg, a, t), dir: repo, argv: [process.execPath, CLI, "agent", "--run", `${O}.job.json`], id: unit, keep: job.keep });
  writeFileSync(`${O}.pane`, `${where}\n`);
  console.log(`[orq agent] ${t} → ${where}${tui ? " (TUI)" : ""}`);
  return 0;
}

/** Add the configured agent label to the child pane or window title, preserving the task title by default. */
export function childTerminalTitle(cfg: Obj, agent: string, title: string): string {
  const display = agentDisplayName(cfg, agent);
  return display === agent ? title : terminalTitle(`${display} · ${title}`);
}

/** The role of a run without --role, from its prefix name (as orq stats reads it), then -R (fix) and -r (review). */
export function roleOf(name: string, ro: boolean, resume: boolean): PickRole {
  return roleFromPrefix(name, ro, resume);
}

/** Where a Claude session's transcript (of this machine's accounts, then the default config dir) might be. */
const claudeAccountDirs = (): string[] => [...claudeAccounts().map((a) => a.dir), process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")];

/** `<prefix>.id`: the session a resumed run's own files (its saved meter, `.guard`) belong to, if any was recorded yet. */
function ownedSession(O: string): string | undefined {
  try { return readFileSync(`${O}.id`, "utf8").trim(); } catch { return undefined; }
}

/** Session turns so far across every resumed run on `session`: the larger of the prefix's saved meter
 *  (`session_turns`, falling back to its last run's `turns`) and the session's own Claude transcript, counted the
 *  same way the run guard does (src/run-guard.ts feed(): a repeated message id is one turn). The saved meter only
 *  counts when the prefix's `.id` is missing or still names this session (rule 4: a meter from another session, on
 *  the same prefix, is never this session's turns). */
export function priorSessionTurns(O: string, session: string): number {
  const prev = ownedSession(O) === undefined || ownedSession(O) === session ? readMeter(O) : undefined;
  const saved = typeof prev?.session_turns === "number" ? prev.session_turns : typeof prev?.turns === "number" ? prev.turns : 0;
  for (const d of claudeAccountDirs()) {
    const f = claudeTranscript(d, session);
    if (f) return Math.max(saved, transcriptTurns(f));
  }
  return saved;
}

/** The prefix's last few run-guard lines (warn/stop, no timestamp, each capped to a sane length), on one line, for
 *  the -R warning below. Must run before the runner deletes `<prefix>.guard` at the start of its own run. */
function recentGuardLines(O: string): string {
  let text = "";
  try { text = readFileSync(`${O}.guard`, "utf8"); } catch { return ""; }
  const lines = text.trim().split("\n").filter(Boolean).slice(-3).map((l) => l.replace(/^\S+\s+/, "").trim().slice(0, 120));
  return lines.length ? `; previous run: ${lines.join(" | ")}` : "";
}

/** -R warnings: the session's context is past the soft limit (keep -R) or at the hard one (start a fresh agent);
 *  context past soft AND session turns past the `turns` soft limit also asks for a fresh agent (a resumed session
 *  already this long and this large is unlikely to recover on its own); and the follow-up names many files the run
 *  never touched (a separate agent may fit better). Read before this launch overwrites the prefix's files. */
export function followUpWarnings(O: string, P: string, session: string, b: Budget): string[] {
  const out: string[] = [], own = ownedSession(O) === undefined || ownedSession(O) === session;
  const prev = own ? readMeter(O) : undefined;
  let ctx = typeof prev?.context === "number" ? prev.context : undefined, transcript: string | undefined;
  for (const d of claudeAccountDirs()) {
    const f = claudeTranscript(d, session);
    if (f) { transcript = f; break; }
  }
  if (ctx === undefined && transcript) ctx = lastContext(transcript);
  const turns = priorSessionTurns(O, session);
  // Below the hard limit -R stays right (the cache keeps the re-send cheap); at it the resumed run would stop on budget.
  const [soft, hard] = b.context, [turnsSoft] = b.turns ?? [];
  if (ctx !== undefined && hard > 0 && ctx >= hard)
    out.push(`session ${session} re-sends ~${kfmt(ctx)} tokens of context, at policy.budget.context hard ${kfmt(hard)}: start a fresh agent instead (same pick, --fresh "context", the fix file plus a summary of the work so far)`);
  else if (ctx !== undefined && soft > 0 && ctx >= soft) {
    if (turnsSoft > 0 && turns >= turnsSoft)
      out.push(`session ${session} has ${turns} turns (policy.budget.turns soft ${turnsSoft}) and re-sends ~${kfmt(ctx)} tokens of context ` +
        `(policy.budget.context soft ${kfmt(soft)}, hard ${kfmt(hard)}): start a fresh agent instead (same pick, --fresh "context", the fix file ` +
        `plus a summary of the work so far)${own ? recentGuardLines(O) : ""}`);
    else
      out.push(`session ${session} re-sends ~${kfmt(ctx)} tokens of context (policy.budget.context soft ${kfmt(soft)}); keep -R, a fresh agent only at the hard limit ${kfmt(hard)}`);
  }
  if (b.scope_new_files > 0) {
    let earlier = "";
    try { earlier = readFileSync((JSON.parse(readFileSync(`${O}.job.json`, "utf8")) as Job).prompt, "utf8"); } catch { /* first run on the prefix */ }
    const wide = newScope(readFileSync(P, "utf8"), earlier, Object.keys(prev?.edits ?? {}));
    if (wide.length >= b.scope_new_files)
      out.push(`the follow-up names ${wide.length} files the run never touched (${wide.slice(0, 5).join(", ")}${wide.length > 5 ? ", ..." : ""}): a separate agent may fit better than continuing this session`);
  }
  return out;
}

/** A launcher's claim on a prefix (<prefix>.lock), held from its liveness check until the runner has written .pid. */
interface Claim { pid: number; at: number; token: string }

/** How long a claim outlives its launcher: the time a launched runner gets to start and write its .pid. */
export const CLAIM_GRACE_MS = 60_000;

/** A claim (the lock's text, its mtime) no longer holds: its launcher is gone and the runner had its time to start. */
export function staleClaim(text: string, mtimeMs: number, now = Date.now()): boolean {
  let c: Partial<Claim> = {};
  try { c = JSON.parse(text) as Claim; } catch { return now - mtimeMs > CLAIM_GRACE_MS; } // still being written
  if (alive(Number(c.pid))) return false;
  return now - (Number(c.at) || mtimeMs) > CLAIM_GRACE_MS;
}

/** Take the prefix's lock, created exclusively (O_EXCL, also on Windows); a stale one is replaced. Undefined: held. */
export function claimPrefix(O: string, now = Date.now()): Claim | undefined {
  const f = `${O}.lock`, c: Claim = { pid: process.pid, at: now, token: randomUUID() };
  mkdirSync(dirname(f), { recursive: true });
  for (let i = 0; i < 3; i++) {
    try { writeFileSync(f, JSON.stringify(c), { flag: "wx" }); return c; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let text: string, mt: number;
    try { text = readFileSync(f, "utf8"); mt = statSync(f).mtimeMs; } catch { continue; } // released meanwhile
    if (!staleClaim(text, mt, now)) return undefined;
    try { if (readFileSync(f, "utf8") === text) rmSync(f, { force: true }); } catch { /* gone */ }
  }
  return undefined;
}

/** A dispatch is working on the prefix, or the runner it launched has not started yet. */
function claimHeld(O: string): boolean {
  try { return !staleClaim(readFileSync(`${O}.lock`, "utf8"), statSync(`${O}.lock`).mtimeMs); } catch { return false; }
}

/** Drop the prefix's lock if it is still this claim's (a later dispatch may own it by now). */
export function releaseClaim(O: string, token: string | undefined): void {
  if (!token) return;
  try { if ((JSON.parse(readFileSync(`${O}.lock`, "utf8")) as Claim).token === token) rmSync(`${O}.lock`, { force: true }); }
  catch { /* none, or not ours */ }
}

/** A live TUI holding a session through another prefix. `finished` means its current `.done` followed its last launch. */
export interface SessionHolder { prefix: string; pid: number; pane: string; finished: boolean }

/** Find a sibling screen for `session`; injected liveness checks keep the lookup testable without a terminal server. */
export function findSessionHolder(folder: string, session: string, excludePrefix = "",
  isAlive: (pid: number) => boolean = alive, isOpen: (pane: string) => boolean = screenOpen): SessionHolder | undefined {
  let files: string[];
  try { files = readdirSync(folder).filter((f) => f.endsWith(".id")); } catch { return undefined; }
  for (const f of files) {
    const prefix = join(folder, f.slice(0, -3));
    if (excludePrefix && resolve(prefix) === resolve(excludePrefix)) continue;
    let id = "", pid = 0, pane = "";
    try { id = readFileSync(join(folder, f), "utf8").trim(); } catch { continue; }
    if (!id || id !== session) continue;
    try { pid = Number(readFileSync(`${prefix}.pid`, "utf8")); } catch { continue; }
    if (!isAlive(pid)) continue;
    try { pane = readFileSync(`${prefix}.pane`, "utf8").trim(); } catch { continue; }
    if (!pane || !isOpen(pane)) continue;
    let finished = false;
    try { finished = statSync(`${prefix}.done`).mtimeMs >= statSync(`${prefix}.run.sh`).mtimeMs; } catch { /* current turn has not ended */ }
    return { prefix, pid, pane, finished };
  }
  return undefined;
}

/** Wait briefly for a completed sibling screen to close; a running holder or timeout is returned for the refusal. */
async function waitForSessionHolder(O: string, session: string, closeAfter: number): Promise<SessionHolder | undefined> {
  let holder = findSessionHolder(dirname(O), session, O);
  if (!holder || !holder.finished) return holder;
  const deadline = Date.now() + Math.min(30_000, Math.max(0, closeAfter * 1000 + 5_000));
  while (Date.now() < deadline) {
    await sleep(Math.min(500, deadline - Date.now()));
    const current = findSessionHolder(dirname(O), session, O);
    if (!current) return undefined;
    if (current.prefix !== holder.prefix || !current.finished) return current;
    holder = current;
  }
  return findSessionHolder(dirname(O), session, O);
}

/** The previous run on prefix `O` is still going: its runner pid is alive, or (no pid file yet / runner gone) its systemd scope is. */
function runLive(O: string, pid: number): boolean {
  if (alive(pid)) return true;
  if (existsSync(`${O}.done`) || process.platform !== "linux") return false; // finished (or no systemd): the pid said it all
  try {
    const unit = (JSON.parse(readFileSync(`${O}.job.json`, "utf8")) as Job).unit;
    return Boolean(unit) && spawnSync("systemctl", ["--user", "is-active", "--quiet", `${unit}.scope`], { timeout: 5_000 }).status === 0;
  } catch { return false; }
}

/** Each reviewer prefix, its rounds and redos share a stem; first and second reviewers can run together. */
export const reviewStem = (name: string): string | undefined =>
  /^review2?-/.test(name) ? name.replace(/-(\d+[a-z]?|[a-z])$/, "") : undefined;

/** A live review run in the same issue folder on the same repo as prefix O, by its prefix name. */
function liveSiblingReview(O: string): string | undefined {
  const stem = reviewStem(basename(O));
  if (!stem) return undefined;
  let names: string[] = [];
  try { names = readdirSync(dirname(O)); } catch { return undefined; }
  for (const f of names) {
    if (!f.endsWith(".pid")) continue;
    const n = f.slice(0, -4), P = join(dirname(O), n);
    if (P === O || reviewStem(n) !== stem) continue;
    let pid = 0;
    try { pid = Number(readFileSync(`${P}.pid`, "utf8")); } catch { continue; }
    if (runLive(P, pid)) return n;
  }
  return undefined;
}

/** OpenCode (v2) plugin for -T: when the main session's run ends, its last answer goes to `orq agent --turn`. */
export function opencodePlugin(O: string, hook: string[]): string {
  return `// orq agent -T end of turn (generated)
import { writeFileSync } from "fs"; import { spawn } from "child_process";
export default {
  id: "orq-turn",
  setup: async (ctx) => {
    const sub = new Set(), text = new Map(); // child sessions (subagents); answer text per session
    (async () => {
      for await (const e of ctx.event.subscribe()) {
        const d = e.data ?? {}, id = d.sessionID;
        if (e.type === "session.created" && d.parentID) sub.add(id);
        if (!id || sub.has(id)) continue;
        if (e.type === "session.execution.started") text.set(id, { msg: "", parts: [] });
        else if (e.type === "session.text.ended") {
          const t = text.get(id) ?? { msg: "", parts: [] };
          if (t.msg !== d.assistantMessageID) { t.msg = d.assistantMessageID; t.parts = []; } // only the last message
          t.parts[d.ordinal ?? t.parts.length] = d.text ?? ""; text.set(id, t);
        } else if (e.type.startsWith("session.execution.") && e.type !== "session.execution.started") {
          const f = ${JSON.stringify(`${O}.turn.md`)}, err = d.error?.message ?? d.error?.data?.message ?? (typeof d.error === "string" ? d.error : d.error ? JSON.stringify(d.error) : "");
          writeFileSync(f, (text.get(id)?.parts ?? []).filter((x) => x !== undefined).join("\\n"));
          spawn(${JSON.stringify(hook[0])}, [...${JSON.stringify(hook.slice(1))}, id, f, e.type.slice(18), String(err)], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        }
      }
    })().catch(() => {});
    return {};
  },
};
`;
}

function recordReviewHead(prefix: string, head: string | undefined): void {
  if (head) writeAtomic(`${prefix}.refs`, refsLine({ head, checked: 0, missing: [] }));
  else rmSync(`${prefix}.refs`, { force: true });
}

/** A review that saw a different checkout cannot attest to the commit pinned at dispatch. */
function discardMovedReview(j: Job): void {
  if (!j.ro || !/^review/i.test(basename(j.prefix))) return;
  const head = readReviewHead(j.prefix);
  if (head && head !== git(j.dir, "rev-parse", "HEAD")) rmSync(`${j.prefix}.refs`, { force: true });
}

/** <prefix>.refs for a write run (the worktree is still there to check against); never fails the run. */
function writeRefs(j: Job, answer: string, start?: string): number {
  if (j.ro || j.throwaway || j.review || !existsSync(j.dir)) return 0;
  try {
    const r = missingRefs(j.dir, answer, start);
    writeFileSync(`${j.prefix}.refs`, refsLine(r));
    return r.missing.length;
  } catch { return 0; }
}

/** Extra .done/notice fields: files the answer names that don't exist, and the guard's warnings during the run. */
function guardFlags(j: Job, missing: number): string {
  const w = (readMeter(j.prefix)?.warnings as unknown[] | undefined)?.length ?? 0;
  return `${missing ? ` refs-missing=${missing}` : ""}${w ? ` guard-warn=${w}` : ""}`;
}

/** Format a herdr completion notice with readable denials, omitting the stored timestamp and agent fields. */
export function herdrDoneLine(title: string, fields: string, answer: string): string {
  const summary = fields.replace(/(?:^|\s)(?:at|agent)=\S+/g, "").trim();
  return `[HERDR-AGENT DONE] ${title} ${readableDeniedField(summary)} answer: ${answer}`;
}

/** Persists this run's outcome in the durable inbox (src/inbox.ts) — before `.done` is written and before any
 *  transport, so `orq wait`/`orq inbox` see it even with no herdr. The one helper every final `.done` write goes
 *  through; never throws. Returns the event id, for the matching `notify()` call to mark it delivered on a real
 *  success. */
export function finishDone(j: Job, status: string, doneText: string, answer = `${j.prefix}.out.md`): string | undefined {
  // The live TUI runner's own `j` may be stale: a `-R` typed into an open screen (see the `typed` branch below)
  // rewrites owner/token in `<prefix>.job.json` for its own follow-up turn without restarting this process. Read
  // the current values from disk so the event is addressed to the right owner and supersedes the right tentative
  // one; fall back to `j`'s own when the file can't be read (e.g. a relaunch that already removed it).
  let owner = j.owner, token = j.token;
  try { ({ owner, token } = JSON.parse(readFileSync(`${j.prefix}.job.json`, "utf8")) as Job); } catch { /* use j's own */ }
  const line = formatDoneLine(j.title, doneText, answer);
  return persistDone({ ...j, owner, token }, status, line, isLoud(line), answer);
}

/** End of a turn on the agent's screen: answer, session and .done from the agent's own hook payload. Never fails the agent. */
function turn(file: string, kind: string, rest: string[]): number {
  let O = "", lockHeld = false;
  // Only a claude turn takes the lock (only it writes .waiting); releasing early, right before notify, keeps the
  // lock from being held for that possibly slow call.
  const release = () => { if (lockHeld) { lockHeld = false; releaseTurnLock(O); } };
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Job; O = j.prefix;
    let answer = "", sid: string | undefined, outcome = "succeeded";
    if (kind === "codex") {
      const e = JSON.parse(rest[rest.length - 1] ?? "{}") as Obj;
      if (e.type !== "agent-turn-complete") return 0;
      answer = String(e["last-assistant-message"] ?? ""); sid = e["thread-id"] as string | undefined;
      // Codex also runs internal turns (e.g. generating the tab title) and notifies for them: only the main thread counts.
      const known = existsSync(`${O}.id`) ? readFileSync(`${O}.id`, "utf8").trim() : "";
      if (known && sid && sid !== known) return 0;
      if (isTitleOnly(answer)) return 0;
    } else if (kind === "claude") {
      const e = JSON.parse(readFileSync(0, "utf8")) as Obj;
      if (e.stop_hook_active) return 0;
      sid = e.session_id as string | undefined;
      answer = String(e.last_assistant_message ?? "") || lastClaudeText(String(e.transcript_path ?? ""));
      // Against the runner's own subagent-wait/no-hook signals, racing this in another process over the same
      // .done/.waiting/job.json: waits a little, then goes on regardless — a final result is never lost to a lock.
      lockHeld = acquireTurnLock(O, 5_000);
      // Claude pauses for background subagents with the same Stop hook a finished turn uses: treat it as still
      // working, not as the end of the run, while any subagent is still pending.
      const pending = pendingSubagents(e.background_tasks);
      if (pending > 0) {
        if (sid) writeFileSync(`${O}.id`, `${sid}\n`);
        writeAtomic(`${O}.waiting`, JSON.stringify({ since: new Date().toISOString(), count: pending, answer }));
        if (existsSync(`${O}.done`)) {
          // The run is working again: its earlier tentative signal is stale, and must not keep later ones (another
          // wait, or the final result) from getting their own pending inbox event.
          supersedeTentativeDone(O, j.token);
          try {
            const cur = JSON.parse(readFileSync(`${O}.job.json`, "utf8")) as Job;
            writeAtomic(`${O}.job.json`, JSON.stringify({ ...cur, token: randomUUID() }, null, 1));
          } catch { /* best effort: the next turn then reuses the same token */ }
          rmSync(`${O}.done`, { force: true });
        }
        return 0;
      }
      rmSync(`${O}.waiting`, { force: true });
    } else if (kind === "opencode") {
      sid = rest[0];
      try { answer = readFileSync(rest[1], "utf8"); rmSync(rest[1], { force: true }); } catch { /* none */ }
      // An older plugin passes no outcome: every end counts as a finished turn.
      outcome = rest[2] || "succeeded";
      if (outcome === "failed") {
        const err = (rest[3] || "unknown error").replace(/\s+/g, " ").trim().slice(0, 300);
        if (resumeFailed(j, err)) return 0;
        answer = `${answer}${answer ? "\n\n" : ""}[orq] ${`OpenCode stopped with an error before finishing: ${err}`}\n`;
      }
    } else { sid = rest[0]; answer = readFileSync(0, "utf8"); }
    writeFileSync(`${O}.out.md`, answer);
    appendFileSync(`${O}.turns`, `${new Date().toISOString()}\n`); // stats: work time ends at the first turn
    if (sid) writeFileSync(`${O}.id`, `${sid}\n`);
    const noReview = noReviewMatch(j.noReview, answer), noVerdict = Boolean(j.review) && /\S/.test(answer) && !hasVerdict(answer);
    // The agent's own run failing or being interrupted says more than whatever text it left behind.
    const why = outcome === "failed" ? " reason=agent-error" : outcome === "interrupted" ? " reason=interrupted"
      : !/\S/.test(answer) ? " reason=empty" : noReview ? " reason=no-review" : noVerdict ? " reason=no-verdict" : "";
    const st = why ? "fail" : "ok";
    discardMovedReview(j);
    const flags = guardFlags(j, writeRefs(j, answer));
    const doneText = `status=${st} rc=0${why}${flags}${freshDone(j)} at=${new Date().toISOString()} agent=${j.agent} mode=tui\n`;
    const inboxId = finishDone(j, st, doneText);
    writeDone(O, doneText);
    release();
    if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${j.title} status=${st} rc=0${why}${flags} answer: ${O}.out.md`, undefined, inboxId);
  } catch (e) { console.error(`orq agent --turn: ${(e as Error).message}`); }
  finally { release(); }
  return 0;
}

/** Times a run whose agent failed by itself (not the model) is resumed in its own screen before the failure is reported. */
const AGENT_ERROR_RESUMES = 2;

/** The agent's run failed on its own side (e.g. OpenCode's "database is locked") with the screen still open: type a
 *  "continue" into it, so the same session carries on instead of the turn ending without an answer. False when the
 *  resumes are used up or there is no screen to type into: the failure is then reported. */
function resumeFailed(j: Job, err: string): boolean {
  const O = j.prefix;
  let pane = "", n = 0;
  try { pane = readFileSync(`${O}.pane`, "utf8").trim(); } catch { return false; }
  try { n = readFileSync(`${O}.resumes`, "utf8").split("\n").filter(Boolean).length; } catch { /* none yet */ }
  // The agent itself must still be running there (its runner alive), not just the pane: a kept pane may hold a shell.
  const running = () => {
    let pid = 0;
    try { pid = Number(readFileSync(`${O}.pid`, "utf8")); } catch { return false; }
    return alive(pid) && screenOpen(pane);
  };
  if (n >= AGENT_ERROR_RESUMES || !running()) return false;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); // let the screen settle after the failure
  if (!running()) return false;
  try { typeInto(pane, `Your run stopped because of an internal error in the tool (${err}), not because of anything you did. Continue the task from where you stopped and end with your complete final answer.`); }
  catch { return false; }
  appendFileSync(`${O}.resumes`, `${new Date().toISOString()} ${err}\n`);
  if (j.parent) notify(j.parent, `[ORQ AGENT WARN] ${j.title} ${`${j.agent} failed by itself (${err}); resumed its session in the screen (${n + 1}/${AGENT_ERROR_RESUMES}), keep waiting`}`);
  return true;
}

/** The `{"title": "..."}` answer of Codex's session-title turn (a JSON object whose only key is `title`). */
function isTitleOnly(answer: string): boolean {
  try {
    const o = JSON.parse(answer) as unknown;
    return typeof o === "object" && o !== null && !Array.isArray(o) && Object.keys(o).length === 1 && "title" in o;
  } catch { return false; }
}

/** How many of the Stop hook's `background_tasks` are a subagent not yet in a finished state (a missing status
 *  counts as running; shells, monitors and every other `type` never count). A missing or malformed field counts
 *  as none. */
function pendingSubagents(tasks: unknown): number {
  if (!Array.isArray(tasks)) return 0;
  const FINISHED = new Set(["completed", "failed", "killed", "stopped", "cancelled"]);
  return tasks.filter((t) => {
    const o = t as Obj | null;
    return Boolean(o) && typeof o === "object" && o!.type === "subagent" && !FINISHED.has(String(o!.status ?? ""));
  }).length;
}

/** The last text Claude wrote, from its transcript (older Stop hooks have no last_assistant_message). */
function lastClaudeText(transcript: string): string {
  let text = "";
  try {
    for (const l of readFileSync(transcript, "utf8").split(/\r?\n/)) {
      try {
        const e = JSON.parse(l) as { type?: string; message?: { content?: { type: string; text?: string }[] } };
        if (e.type !== "assistant") continue;
        const t = (e.message?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
        if (t) text = t;
      } catch { /* not JSON */ }
    }
  } catch { /* no transcript */ }
  return text;
}

/** agents.<name>.no_review tested against the start of the answer (first line) or, for a short answer, the whole
 *  thing — not anywhere in a long one, so a review that quotes the phrase while discussing real code doesn't match.
 *  An invalid pattern is logged and ignored rather than killing the runner. */
function noReviewMatch(pattern: unknown, answer: string): boolean {
  if (pattern === undefined) return false;
  if (typeof pattern !== "string" || !pattern.trim()) {
    console.error(`orq agent: ignoring invalid agents.<name>.no_review ${JSON.stringify(pattern)}: expected a non-empty regex string`);
    return false;
  }
  let re: RegExp;
  try { re = new RegExp(pattern, "m"); } catch (e) {
    console.error(`orq agent: ignoring invalid agents.<name>.no_review pattern ${JSON.stringify(pattern)}: ${(e as Error).message}`);
    return false;
  }
  const first = answer.split(/\r?\n/, 1)[0] ?? "";
  return re.test(first) || (answer.trim().length <= 200 && re.test(answer));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A -T agent is idle when its turn ended (.done exists) and, for `idleMs`, nothing touched .done (a follow-up removes
 *  it, a turn's end rewrites it) and the screen was not seen busy (`busyAt`, epoch ms, from herdr's agent status). */
export function idleExpired(done: string, idleMs: number, now = Date.now(), busyAt = 0): boolean {
  try { return idleMs > 0 && now - Math.max(statSync(done).mtimeMs, busyAt) >= idleMs; } catch { return false; }
}

/** Whether a TUI run has evidence of starting after launch: herdr busy, hook output, or a changed screen/worktree. */
export function tuiStarted(o: { launchAt: number; busyAt?: number; doneAt?: number; hookAt?: number; waitingAt?: number; before: Probe; current: Probe }): boolean {
  return (o.busyAt ?? 0) >= o.launchAt || (o.doneAt ?? 0) >= o.launchAt || (o.hookAt ?? 0) >= o.launchAt || (o.waitingAt ?? 0) >= o.launchAt
    || (o.before.screen !== undefined && o.current.screen !== undefined && o.before.screen !== o.current.screen)
    || o.before.tree !== o.current.tree;
}

/** The start watchdog's next action; timeout 0 disables it, and unreadable screens can only warn. */
export function tuiStartDecision(o: { launchAt: number; now: number; timeoutMs: number; idleMs: number; started: boolean; warned: boolean; screenReadable: boolean }): "wait" | "warn" | "fail" {
  if (o.timeoutMs <= 0 || o.started) return "wait";
  const elapsed = o.now - o.launchAt;
  if (o.screenReadable && o.idleMs > 0 && elapsed >= o.idleMs) return "fail";
  if (!o.warned && elapsed >= o.timeoutMs) return "warn";
  return "wait";
}

/** Poll active TUI watches at a bounded rate; 0 means no hook, idle close, unconfirmed start, policy.progress or
 *  the subagent_wait_min bound needs another tick. `progressActive`/`waitingActive`: on for the run's whole
 *  duration (not just while something is currently pending), so the tick keeps going on tmux (no hookWatch) even
 *  once the other two watches have nothing left to check — otherwise it would never fire again for the rest of a
 *  long session. */
export function tuiWatchDelay(o: { hookWatch: boolean; idleMs: number; startTimeoutMs: number; started: boolean; progressActive?: boolean; waitingActive?: boolean }): number {
  if (o.hookWatch) return 15_000;
  const timeouts = [o.idleMs, o.started ? 0 : o.startTimeoutMs].filter((ms) => ms > 0);
  if (timeouts.length) return Math.min(30_000, Math.max(1_000, Math.min(...timeouts) / 2));
  return o.progressActive || o.waitingActive ? 30_000 : 0;
}

/** A -T turn ended without its hook: the screen was seen busy (`busyAt`) after the last .done (if any), and has been
 *  idle since `idleSince` for `graceMs`. All times epoch ms; 0 = never seen. */
export function missedTurn(done: string, busyAt: number, idleSince: number, graceMs: number, now = Date.now()): boolean {
  if (!busyAt || !idleSince || idleSince < busyAt || now - idleSince < graceMs) return false;
  try { return statSync(done).mtimeMs < busyAt; } catch { return true; }
}

/** A busy/blocked reading seen once a `.done` exists starts a new turn only if the pane was seen idle after that
 *  `.done` was written (`idleSeenSinceDone`) or it has stayed busy for at least this long since its mtime without
 *  an idle tick in between (a follow-up typed at once, no idle observed): herdr's own status lags the hook by up
 *  to a poll interval, so a reading from right after `.done` is written would otherwise look like a fresh turn
 *  that never got its own hook. */
const NEW_TURN_BUSY_MS = 30_000;

const NO_HOOK_GRACE_S = 90;

/** What a -T screen looks like on one tick: its last lines (undefined when unreadable) and the worktree's state. */
export interface Probe { screen: string | undefined; tree: string }

/** Remove terminal clocks and spinner glyphs before deciding whether a TUI screen showed new work. */
/** Is the agent visibly still working although herdr shows it idle: a busy marker (`busy`, agents.<name>.tui_busy) in
 *  the screen's last lines (a subagent, a background task), or the screen or the worktree changed since `prev`? */
export function stillWorking(cur: Probe, prev?: Probe, busy?: RegExp): boolean {
  const tail = (cur.screen ?? "").trimEnd().split("\n").slice(-8).join("\n");
  if (busy?.test(tail)) return true;
  return Boolean(prev) && ((prev!.screen !== undefined && cur.screen !== undefined && prev!.screen !== cur.screen) || prev!.tree !== cur.tree);
}

/** Watches a -T turn on herdr for its missing hook. Each `tick` reads herdr's status for the pane (`status`) and, once
 *  the turn looks over without .done being rewritten, the screen and worktree (`probe`); true = signal it now.
 *  With no `.done` yet (first turn, or `-R`, which removes it) a busy reading always starts a watch, as before. Once
 *  a `.done` exists, a busy reading only counts as a new turn per `NEW_TURN_BUSY_MS`'s doc comment; otherwise it
 *  belongs to the turn that just ended (herdr's status lagging the hook) and `busyAt` is left alone. A `.done`
 *  rewritten later (a confirmed turn, or a later no-hook tick) resets this. */
export function hookWatch(o: { done: string; graceMs: number; busy?: RegExp; status: () => string | undefined; probe: () => Probe }) {
  let idleSince = 0, prev: Probe | undefined, doneMtime = 0, idleSeenSinceDone = false;
  const w = {
    busyAt: 0,
    tick(now = Date.now()): boolean {
      let m = 0;
      try { m = statSync(o.done).mtimeMs; } catch { /* no .done yet */ }
      if (m !== doneMtime) { doneMtime = m; idleSeenSinceDone = false; }
      const st = o.status();
      if (st === "working" || st === "blocked") {
        if (!doneMtime || idleSeenSinceDone || now - doneMtime >= NEW_TURN_BUSY_MS) { w.busyAt = now; idleSince = 0; prev = undefined; }
      } else if (st === "idle" || st === "done") {
        idleSince ||= now;
        if (doneMtime) idleSeenSinceDone = true;
      }
      if (!idleSince || !missedTurn(o.done, w.busyAt, idleSince, 0, now)) return false;
      const cur = o.probe();
      if (stillWorking(cur, prev, o.busy)) idleSince = now;
      prev = cur;
      return missedTurn(o.done, w.busyAt, idleSince, o.graceMs, now);
    },
  };
  return w;
}

/** The worktree's state: HEAD, the changed paths and their mtimes (an edit to an already changed file counts too). */
function treeState(dir: string): string {
  const st = spawnSync("git", ["-C", dir, "status", "--porcelain", "-z"], { encoding: "utf8", timeout: 10_000 });
  const head = spawnSync("git", ["-C", dir, "rev-parse", "-q", "HEAD"], { encoding: "utf8", timeout: 5_000 }).stdout ?? "";
  const files = (st.stdout ?? "").split("\0").filter(Boolean).map((e) => {
    const f = e.slice(3);
    try { return `${e}@${statSync(join(dir, f)).mtimeMs}`; } catch { return e; }
  });
  return `${head.trim()}\n${files.join("\n")}`;
}

/** Read a herdr pane or `tmux:<target>` screen; undefined marks a failed read rather than an empty screen. */
export function readPane(pane: string, lines: number,
  run: (command: string, args: string[]) => { status: number | null; stdout: string; error?: unknown } =
    (command, args) => spawnSync(command, args, { encoding: "utf8", timeout: 5_000 })): string | undefined {
  if (!pane || pane.startsWith("pid:")) return undefined;
  const tmux = pane.startsWith("tmux:");
  try {
    const r = run(tmux ? "tmux" : "herdr", tmux ? ["capture-pane", "-p", "-t", pane.slice(5), "-S", `-${lines}`]
      : ["pane", "read", pane, "--lines", String(lines), "--format", "text"]);
    return r.status === 0 && !r.error ? r.stdout : undefined;
  } catch { return undefined; }
}

/** The agent's tui_busy regex; an invalid one is reported and ignored. */
function busyRe(pattern: string | undefined): RegExp | undefined {
  if (!pattern) return undefined;
  try { return new RegExp(pattern, "m"); } catch (e) {
    console.error(`orq agent: ignoring invalid agents.<name>.tui_busy pattern ${JSON.stringify(pattern)}: ${(e as Error).message}`);
    return undefined;
  }
}

/**
 * Per-run lock (`<prefix>.turn.lock`) against `turn()` (another process) racing the runner's own subagent-wait and
 * no-hook signals over the same `.done`/`.waiting`/`job.json` state.
 *
 * - Create: the pid is written to a unique temporary file first, then linked to the lock path (`linkSync`, atomic,
 *   fails with EEXIST) — the lock never exists without its full content. A filesystem that can't hard-link (any
 *   `linkSync` error but EEXIST) falls back to an exclusive create (`wx`) directly on the lock path.
 * - A hook (`turn()`, or a typed `-R`'s launcher) never removes a lock it doesn't own, stale or not: it polls up
 *   to a timeout and goes on without the lock rather than lose a final result or block a follow-up.
 * - Only the runner's own attempt may remove a stale lock, and only within that same attempt (create, and on
 *   EEXIST, check-then-remove-then-create-again) — there is one runner per run, so no one else can be racing it
 *   to remove the very same stale lock. A valid, dead pid is stale at once; empty or invalid content (possible
 *   only through the fallback create, briefly, before its write lands) is stale only once the file is 10 s old.
 * - Release: only by the owner (its pid still in the file) — a later holder may already own it by then.
 */
const turnLockFile = (O: string): string => `${O}.turn.lock`;

function createTurnLock(O: string): boolean {
  const f = turnLockFile(O), tmp = `${f}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, String(process.pid));
    try { linkSync(tmp, f); return true; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      try { writeFileSync(f, String(process.pid), { flag: "wx" }); return true; }
      catch (e2) { if ((e2 as NodeJS.ErrnoException).code === "EEXIST") return false; throw e2; }
    }
  } finally { rmSync(tmp, { force: true }); }
}

function staleTurnLock(O: string): boolean {
  const f = turnLockFile(O);
  let text: string;
  try { text = readFileSync(f, "utf8"); } catch { return false; } // gone already
  const pid = Number(text);
  if (text && Number.isInteger(pid) && pid > 0) return !alive(pid);
  try { return Date.now() - statSync(f).mtimeMs >= 10_000; } catch { return false; }
}

/** A single attempt; `removeStale` only for the runner's own calls (see the lock's rules above). */
function tryTurnLock(O: string, removeStale: boolean): boolean {
  if (createTurnLock(O)) return true;
  if (!removeStale || !staleTurnLock(O)) return false;
  rmSync(turnLockFile(O), { force: true });
  return createTurnLock(O);
}

/** A hook's or a launcher's own acquire: polls up to `timeoutMs`, never removes a stale lock, then goes on without
 *  it — a final result, or a follow-up, is never lost to a lock. */
export function acquireTurnLock(O: string, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (tryTurnLock(O, false)) return true;
    if (Date.now() >= deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

/** Drops the lock if it is still this process's (a later holder may own it by now). */
export function releaseTurnLock(O: string): void {
  const f = turnLockFile(O);
  try { if (readFileSync(f, "utf8") === String(process.pid)) rmSync(f, { force: true }); } catch { /* none, or not ours */ }
}

const mtimeOrZero = (file: string): number => { try { return statSync(file).mtimeMs; } catch { return 0; } };

/** Signals a -T turn whose end-of-turn hook never fired: .done (status=unconfirmed reason=no-hook) and the done line,
 *  with the screen's last lines as the answer, so the conductor isn't left waiting. Tentative: a late hook still
 *  overwrites both and sends the authoritative done line; `orq wait` holds it while the agent is open. Never
 *  destroys a real answer: a confirmed `.done` (not itself `unconfirmed`) with an `.out.md` has that answer saved
 *  to `<prefix>.out.md.prev` first, named in the tentative text; a `-R` follow-up removes it with the others.
 *  Takes the per-run lock (its own attempt, see above); returns false without touching anything if it can't, or if
 *  the state no longer matches what made the caller decide to fire — no `.waiting` and `.done`'s mtime unchanged
 *  from `expectedDoneMtime` (0 = absent). */
export function noHook(j: Job, pane: string, expectedDoneMtime = 0): boolean {
  const O = j.prefix;
  if (!tryTurnLock(O, true)) return false;
  try {
    if (existsSync(`${O}.waiting`) || mtimeOrZero(`${O}.done`) !== expectedDoneMtime) return false;
    let prevNote = "";
    try {
      if (!/^status=unconfirmed\b/.test(readFileSync(`${O}.done`, "utf8")) && existsSync(`${O}.out.md`)) {
        copyFileSync(`${O}.out.md`, `${O}.out.md.prev`);
        prevNote = ` Its last confirmed answer is saved at ${O}.out.md.prev.`;
      }
    } catch { /* no earlier .done: nothing to preserve */ }
    writeFileSync(`${O}.out.md`, `${"The agent's end-of-turn hook did not fire; its turn looks finished (the screen went quiet)."}${prevNote} ${"Tentative: if the hook fires later, a final done line replaces this one. Last lines of the screen:"}\n\n${readPane(pane, 80) ?? ""}`);
    const doneText = `status=unconfirmed rc=0 reason=no-hook${freshDone(j)} at=${new Date().toISOString()} agent=${j.agent} mode=tui\n`;
    const inboxId = finishDone(j, "unconfirmed", doneText);
    writeDone(O, doneText);
    releaseTurnLock(O); // before notify: never held during that possibly slow call
    if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${j.title} status=unconfirmed rc=0 reason=no-hook answer: ${O}.out.md`, undefined, inboxId);
    return true;
  } finally { releaseTurnLock(O); } // harmless if already released above
}

/** Default for agents.<name>.subagent_wait_min: minutes a -T claude turn may stay pending on a background subagent
 *  before the runner signals anyway (fractions allowed, 0 = no limit). */
export const SUBAGENT_WAIT_MIN = 30;

/** Decided from `now` so tests don't wait: has `<prefix>.waiting`'s `since` (an ISO timestamp, from the turn that
 *  wrote it) stood longer than `boundMin` minutes? `boundMin <= 0` disables the bound. */
export function subagentWaitExpired(since: string, boundMin: number, now = Date.now()): boolean {
  if (!(boundMin > 0)) return false;
  const at = Date.parse(since);
  return Number.isFinite(at) && now - at >= boundMin * 60_000;
}

/** A turn stuck waiting on background subagents past agents.<name>.subagent_wait_min signals tentatively
 *  (status=unconfirmed reason=subagents), through the same helpers `noHook` uses, with the saved turn's own answer
 *  as the body. `orq wait` returns on this one (unlike reason=no-hook): its wait was already bounded. Takes the
 *  per-run lock (its own attempt, see above); returns false without touching anything if it can't, or if
 *  `<prefix>.waiting` — re-read fresh under the lock, not the caller's own copy — no longer has the same `since`
 *  the caller decided to fire on (gone, or a new wait episode). */
export function signalSubagentWait(j: Job, expectedSince: string): boolean {
  const O = j.prefix;
  if (!tryTurnLock(O, true)) return false;
  try {
    let waiting: { since: string; count: number; answer: string } | undefined;
    try { waiting = JSON.parse(readFileSync(`${O}.waiting`, "utf8")); } catch { /* a final turn arrived */ }
    if (!waiting || waiting.since !== expectedSince) return false;
    writeFileSync(`${O}.out.md`, `${"Still waiting on background subagent(s) after the configured limit (agents.<name>.subagent_wait_min); its last turn:"}\n\n${waiting.answer}`);
    const doneText = `status=unconfirmed rc=0 reason=subagents${freshDone(j)} at=${new Date().toISOString()} agent=${j.agent} mode=tui\n`;
    const inboxId = finishDone(j, "unconfirmed", doneText);
    writeDone(O, doneText);
    rmSync(`${O}.waiting`, { force: true });
    releaseTurnLock(O); // before notify: never held during that possibly slow call
    if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${j.title} status=unconfirmed rc=0 reason=subagents answer: ${O}.out.md`, undefined, inboxId);
    return true;
  } finally { releaseTurnLock(O); } // harmless if already released above
}

/** herdr's view of the agent on a pane: working | blocked | idle | done | unknown; undefined when it can't be read. */
function paneStatus(pane: string): string | undefined {
  const r = spawnSync("herdr", ["pane", "get", pane], { encoding: "utf8", timeout: 5_000 });
  try { return r.status === 0 ? (JSON.parse(r.stdout).result?.pane?.agent_status as string | undefined) : undefined; } catch { return undefined; }
}

/** Splits a stream into lines for `each`. */
function lines(s: NodeJS.ReadableStream | null, each: (l: string) => void): Promise<void> {
  return new Promise((res) => {
    if (!s) return res();
    let buf = "";
    s.setEncoding("utf8");
    s.on("data", (c: string) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { each(buf.slice(0, i).replace(/\r$/, "")); buf = buf.slice(i + 1); } });
    s.on("end", () => { if (buf) each(buf); res(); });
    s.on("error", () => res());
  });
}

/** The answer of a run whose command never started: what failed and what to do, for the conductor. */
export const spawnFailText = (j: Pick<Job, "agent" | "argv">, e: NodeJS.ErrnoException) =>
  `orq agent: ${j.agent} could not start (${e.code ?? "error"}): ${e.message}\n` +
  (e.code === "E2BIG" ? "The prompt (with its -i attachments) is too big to pass as an argument: attach less (e.g. the round's diff only) and let the agent read the rest with git.\n"
    : e.code === "ENOENT" ? `Command not found: ${j.argv[0]}. Is it installed for the current PATH (and Node version)?\n` : "");

/** Largest command line the OS takes: Linux caps each argument (MAX_ARG_STRLEN, 128 KiB); Windows the whole line: ~32 KB
 * for a native program, ~8191 characters for what goes through cmd.exe (.cmd/.bat shims, as most npm-installed CLIs).
 * `ext` is the extension `argv[0]` resolves to on Windows (undefined = not found, so cmd.exe gets it). */
export function argvTooBig(argv: string[], platform = process.platform, ext?: string): string | undefined {
  const kb = (n: number) => `${Math.round(n / 1024)} KB`;
  if (platform === "win32") {
    const n = argv.reduce((s, a) => s + a.length + 3, 0);
    if (viaCmdExe(argv[0], ext)) return n > 8_191
      ? `the command line is ${n} characters (${argv[0]} runs through cmd.exe, which takes only ~8191; a native .exe on PATH takes ~32 KB)`
      : undefined;
    return n > 32_000 ? `the command line is ${kb(n)} (Windows takes ~32 KB)` : undefined;
  }
  const big = Math.max(0, ...argv.map((a) => Buffer.byteLength(a)));
  if (platform === "linux" && big >= 128 * 1024) return `one argument is ${kb(big)} (Linux takes 128 KB per argument)`;
  const total = argv.reduce((s, a) => s + Buffer.byteLength(a) + 1, 0);
  return total > 1_000_000 ? `the command line is ${kb(total)} (over ~1 MB)` : undefined;
}

/** Commits everything in `dir` for an agent that can't; returns the line for its answer. */
function orqCommit(dir: string, msg: string): string {
  const add = spawnSync("git", ["-C", dir, "add", "-A"], { encoding: "utf8" });
  const c = add.status === 0 ? spawnSync("git", ["-C", dir, "commit", "-q", "-m", msg], { encoding: "utf8" }) : add;
  return c.status === 0 ? `${git(dir, "rev-parse", "--short", "HEAD")} ${msg}`
    : `FAILED (exit ${c.status}): ${(c.stderr || c.stdout).trim()}. The changes are still in the worktree.`;
}

const GUARD_MS = () => Math.max(30, Number(process.env.ORQ_QUOTA_GUARD_S ?? 180)) * 1000;

/** Why orq stopped a run: the account's quota (quota guard), the run's own budget or a loop (run guard), or `orq agent stop`. */
interface Stop { reason: "quota" | "budget" | "loop" | "stopped"; why: string; fields?: [string, string | number][] }

const ON_REQUEST: Stop = { reason: "stopped", why: "requested with orq agent stop" };

/** Checks once a second for this run's stop request and calls `stop` once. On a screen whose turn already ended the
 *  request came too late: it is dropped, so it can't stop a follow-up typed later. */
function watchStop(j: Job, stop: (s: Stop) => void): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (!stopRequested(j.prefix, j.unit)) return;
    if (finalDone(j.prefix)) { clearStop(j.prefix, j.unit); return; }
    clearInterval(timer);
    stop(ON_REQUEST);
  }, 1000);
  timer.unref();
  return timer;
}

/** Answer and .done of a run orq stopped: the work stays in the worktree and the session, and the answer says how to go on. */
export function guardStopped(j: Job, s: Stop, meter?: Meter): void {
  const O = j.prefix, g = j.quotaGuard;
  const sid = existsSync(`${O}.id`) ? readFileSync(`${O}.id`, "utf8").trim() : j.session ?? "";
  const kept = `The work so far stays in the worktree${sid ? ` and in session ${sid}` : ""}.`;
  const dirty = (s.reason === "loop" || s.reason === "stopped") && existsSync(j.dir) && Boolean(git(j.dir, "status", "--porcelain"));
  const text = s.reason === "stopped"
    ? `stopped on request (orq agent stop); this is not a failure of the agent\n\n${dirty ? `The worktree has uncommitted changes, left as they are: ${j.dir}\n` : ""}`
      + `${sid ? `The session is ${sid}: continue it with \`orq agent ... -R ${sid}\`.\n` : ""}`
    : s.reason === "quota"
    ? `quota exhausted: account ${g?.account} (${s.why}); stopped by orq before the limit\n\n${kept} Re-pick (the account is blocked until it resets) ` +
      `and continue with \`orq agent ... -c <other account> -R ${sid || "<session>"}\` (the session is copied to the new account).\n`
    : `stopped by orq: reason=${s.reason} (${s.why})${meter ? `; readings: ${meterLine(meter)}` : ""}\n\n${kept} Re-plan before going on: ` +
      `look at the worktree, then give a narrower task or start a fresh agent with a summary of what was done; repeating the same ` +
      `instructions with -R usually repeats the same loop. Limits: [policy.budget] (see ${O}.guard).\n`;
  writeFileSync(`${O}.out.md`, text);
  const acct = s.reason === "quota" && g ? ` account=${g.account}` : "";
  const loopFields = (s.fields ?? []).map(([k, v]) => ` ${doneField(k, v)}`).join("");
  const dirtyField = s.reason === "loop" || s.reason === "stopped" ? ` dirty=${dirty ? "yes" : "no"}` : "";
  const fields = `status=fail rc=3 reason=${s.reason}${acct}${loopFields}${dirtyField}`;
  const doneText = `${fields}${freshDone(j)} at=${new Date().toISOString()} agent=${j.agent}${j.tui ? " mode=tui" : ""}\n`;
  const inboxId = finishDone(j, "fail", doneText);
  writeDone(O, doneText);
  if (j.parent) notify(j.parent, herdrDoneLine(j.title, fields, `${O}.out.md`), undefined, inboxId);
}

const TICK_MS = () => Math.max(5, Number(process.env.ORQ_GUARD_TICK_S ?? 30)) * 1000;

/**
 * The run guard's loop: every few seconds, the readings (fed by the caller from the agent's stream, or read here from
 * Claude's transcript for -T) are saved to <prefix>.meter.json and the board's state, each soft limit warns the
 * conductor once, and a hard limit or a loop calls `stop`. `flush` takes the last readings when the run ends.
 */
function watchRun(j: Job, mt: Meter, save: (meter: Obj) => void, stop: (s: Stop) => void, evidence?: () => void): { timer?: NodeJS.Timeout; flush: () => void } {
  const b = j.budget, O = j.prefix, warned = new Set<string>(), warnings: string[] = [];
  // Only streams the meter can read: anything else would show readings of 0 that mean "unknown".
  const readable = j.tui ? j.format === "claude" : j.format === "claude" || j.format === "opencode";
  if (!b || !readable) return { flush: () => undefined };
  const write = !j.ro && !j.throwaway;
  const cdir = j.env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  let tf = j.tui && j.format === "claude" && j.session ? claudeTranscript(cdir, j.session) : undefined;
  let at = 0, fired = false;
  try { if (tf) at = statSync(tf).size; } catch { /* new session */ } // a resumed transcript: only this run's turns count
  const read = () => {
    if (!j.tui || j.format !== "claude" || !j.session) return;
    tf ??= claudeTranscript(cdir, j.session);
    if (!tf) return;
    const r = tailLines(tf, at);
    at = r.at;
    for (const l of r.lines) feed(mt, l);
  };
  const keep = () => {
    const snap = snapshot(mt, warnings, j.priorTurns);
    try { writeAtomic(`${O}.meter.json`, JSON.stringify(snap)); } catch { /* best effort */ }
    save({ ...snap, line: meterLine(mt) });
  };
  let lastTree = write && existsSync(j.dir) ? treeState(j.dir) : undefined;
  if (lastTree !== undefined) progress(mt, lastTree);
  const timer = setInterval(() => {
    if (fired) return;
    try {
      read();
      if (write && existsSync(j.dir)) {
        const current = treeState(j.dir);
        if (lastTree !== undefined && current !== lastTree) evidence?.();
        lastTree = current; progress(mt, current);
      }
      const v = judge(mt, b, warned, write);
      for (const w of v.warn) {
        warnings.push(w);
        appendFileSync(`${O}.guard`, `${new Date().toISOString()} warn ${w}\n`);
        if (j.parent) notify(j.parent, `[ORQ AGENT WARN] ${j.title} ${w}; ${meterLine(mt)} (see ${O}.guard)`);
      }
      keep();
      if (v.stop) {
        fired = true;
        clearInterval(timer);
        appendFileSync(`${O}.guard`, `${new Date().toISOString()} stop reason=${v.stop.reason} ${v.stop.why}\n`);
        stop(v.stop);
      }
    } catch { /* a failed reading never stops the agent */ }
  }, TICK_MS());
  timer.unref();
  return { timer, flush: () => { try { read(); keep(); } catch { /* best effort */ } } };
}

/** Block the account in orq pick until its window resets (best effort, same as `orq block <acct> --quota`). */
function blockAccount(acct: string, why: string): void {
  spawnSync(process.execPath, [CLI, "block", acct, "--quota", "--reason", `quota guard: ${why}`], { stdio: "ignore", timeout: 30_000 });
}

/** The agent's environment: the runner's without the conductor's identity, plus the agent's own settings. The runner keeps
 *  the identity for what it does on the conductor's behalf (the review retry); notices and events use the job's fields. */
export function childEnv(j: Pick<Job, "env" | "unset" | "cap" | "parent">, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...workerEnv(base, j.parent), ...j.env, NODE_OPTIONS: withHeap(j.env.NODE_OPTIONS ?? base.NODE_OPTIONS, heapMB(j.cap)) };
  for (const k of j.unset) delete env[k];
  return env;
}

/** The files of a run that move to <prefix>.try<n> when it is retried (the relaunch writes its own .diff and .prompt.md). */
const TRY_FILES = [".out.md", ".log", ".run.sh", ".job.json", ".id", ".refs"];

/** A headless review that ended without a verdict: re-pick without every reviewer that already failed, keep this try as
 *  <prefix>.try<n>.* (orq stats counts it) and relaunch on the same prefix, so `orq wait` only sees the final verdict.
 *  Returns the new pick, or undefined when nothing was relaunched (the failure is then reported as usual). */
function retryReview(j: Job, done: string): string | undefined {
  const r = j.retry!, O = j.prefix;
  const log = (s: string) => appendFileSync(`${O}.log`, `[orq agent] ${s}\n`);
  // The issue changed hands while this review ran: leave its files alone. The relaunch itself checks again, under the lock.
  const notOurs = dispatchRefusal(O, j.owner ?? "");
  if (notOurs) { log(`no retry: ${notOurs}`); return undefined; }
  // The relaunch must look like the conductor's own call: its pane gets the notices, the same terminal host.
  const env: NodeJS.ProcessEnv = { ...process.env, ORQ_TERMINAL: j.host };
  if (j.parent) env.HERDR_PANE_ID = j.parent; else delete env.HERDR_PANE_ID;
  if (r.conductor) env.ORQ_CONDUCTOR_AGENT = r.conductor;
  const orq = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: r.cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 120_000 });
  const stem = reviewStem(basename(O));
  const siblingStem = stem?.startsWith("review2-") ? `review-${stem.slice("review2-".length)}`
    : stem?.startsWith("review-") ? `review2-${stem.slice("review-".length)}` : undefined;
  let siblingPick = "";
  if (siblingStem) { try { siblingPick = readFileSync(`${join(dirname(O), siblingStem)}.pick`, "utf8"); } catch { /* no sibling pick */ } }
  const siblingAgent = /(?:^|\s)-a\s+(\S+)/.exec(siblingPick)?.[1];
  const excluded = [...new Set([...r.tried, ...(siblingAgent ? [siblingAgent] : [])])];
  const p = orq(["pick", ...r.pick, ...excluded.flatMap((x) => ["--exclude-agent", x])]);
  const next = p.status === 0 ? p.stdout.trim().split("\n").pop()!.trim() : "";
  if (!/(^|\s)-a \S/.test(next)) {
    log(`no other reviewer to retry with (pick exit ${p.status}): ${(p.stderr ?? "").trim()}${p.stdout?.trim() ? `; output: ${p.stdout.trim()}` : ""}`);
    return undefined;
  }
  let n = 1;
  while (existsSync(`${O}.try${n}.done`)) n++;
  const T = `${O}.try${n}`, moved = TRY_FILES.filter((s) => existsSync(O + s));
  for (const s of moved) renameSync(O + s, T + s);
  writeAtomic(`${T}.done`, `${done}\n`);
  rmSync(`${O}.pid`, { force: true }); // or the relaunch would see this runner as a live run on the prefix
  const a = orq(["agent", ...next.split(/\s+/), ...r.argv],
    { ORQ_REVIEW_RETRY: JSON.stringify({ tried: r.tried, left: r.left - 1 }), ORQ_REVIEW_RETRY_OWNER: j.owner });
  if (a.status !== 0) {
    rmSync(`${T}.done`, { force: true });
    for (const s of moved) if (!existsSync(O + s)) renameSync(T + s, O + s);
    log(`the retry with ${next} did not start (exit ${a.status}): ${(a.stderr ?? "").trim()}`);
    return undefined;
  }
  if (stem) writeFileSync(`${join(dirname(O), stem)}.pick`, `${next}\n`);
  if (j.parent) {
    const why = done.replace(/(?:^|\s)(?:at|agent)=\S+/g, "").trim();
    notify(j.parent, `[HERDR-AGENT RETRY] ${j.title} ${j.agent} ${readableDeniedField(why)} → ${"retrying with"} ${next} `
      + `on the same prefix (keep waiting for it; failed try: ${T}.out.md)`);
  }
  return next;
}

/** The runner's own CPU-idle baseline for the agent child it just spawned (GH-46): a board that wasn't running
 *  when the agent went idle has nothing in cpu.json to go on, so the runner keeps one itself, from the moment it
 *  spawns the child, in its state file (`cpuBase`). One sample right away, then every 5 minutes, using the same
 *  idleFor rule as the board (it moves only when real work happened); unref'd, async, never overlapping, and a
 *  failed sample is just skipped — it never affects the run. `pid` ties the baseline to this child specifically. */
function watchCpuBase(childPid: number, state: (extra: Obj) => void): { clear: () => void } {
  const base: CpuBase = {}, UNIT = "self";
  let sampling = false, cleared = false;
  const sample = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const ticks = treeCpuTicks(childPid, await processTableAsync());
      // A sample still in flight when clear() runs (the child just ended) must not write a state file the
      // run is done with.
      if (ticks !== undefined && !cleared) {
        idleFor(base, UNIT, ticks, Date.now());
        const b = base[UNIT];
        state({ cpuBase: { pid: childPid, ticks: b.ticks, at: b.at } });
      }
    } catch { /* a failed sample never affects the run */ } finally { sampling = false; }
  };
  void sample();
  const timer = setInterval(() => { void sample(); }, 5 * 60_000);
  timer.unref();
  return { clear: () => { cleared = true; clearInterval(timer); } };
}

async function runJob(file: string): Promise<number> {
  const j = JSON.parse(readFileSync(file, "utf8")) as Job, O = j.prefix;
  writeFileSync(`${O}.pid`, String(process.pid));
  releaseClaim(O, j.claim); // .pid now guards the prefix
  const stateF = join(stateDir(), "agents", `${j.unit}.json`);
  const at = new Date().toISOString();
  let meterState: Obj | undefined;
  let progressState: Obj | undefined;
  let runnerState: Obj = {};
  const state = (extra: Obj = {}) => { runnerState = { ...runnerState, ...extra }; try { writeAtomic(stateF, JSON.stringify({ pid: process.pid, prefix: O, title: j.title, agent: j.agent, model: argvModel(j.argv), host: j.host, cap: j.cap, at, role: j.role,
    ...(progressState ? { progress: progressState } : {}),
    ...(j.account ? { account: j.account } : {}), ...(meterState ? { meter: meterState } : {}), ...runnerState })); } catch { /* best effort */ } };
  const recorder = createProgressRecorder((record) => { progressState = record as Obj; state(); });
  const recordProgress = (activity: string, source: "log" | "screen" | "worktree", changed = false) => recorder.record(activity, source, changed || source !== "log");
  const tuiEvidence = createTuiEvidence((activity, source) => recordProgress(activity, source, true));
  // This run's own report to its conductor that it looks wrong (GH-121 part 2, policy.progress): fed from the
  // freshest of the same evidence `agentProgress` (src/progress.ts) would read from disk — the live `recorder`
  // plus, for a Claude screen session, its transcript (a Claude TUI's screen is never fed to `recorder`: its real
  // evidence is the transcript, read here the same way a cold read of this run would). Ticked from whatever tick
  // the runner already has: the TUI tick below, and a dedicated timer for a headless run (see onSpawn).
  const progressWatch: ProgressWatchState = {};
  let progressSeq = 0;
  const emitProgress = (liveState: ProgressState, now = Date.now()): void => {
    if (!j.progress || (j.progress.quietMin <= 0 && j.progress.everyMin <= 0)) return;
    try {
      const candidates: EvidenceCandidate[] = [];
      if (recorder.current) candidates.push({ activity: recorder.current.activity, at: recorder.current.activityAt, source: recorder.current.activitySource as EvidenceCandidate["source"] });
      if (j.tui && j.format === "claude" && j.session) {
        const config = typeof j.env.CLAUDE_CONFIG_DIR === "string" ? j.env.CLAUDE_CONFIG_DIR : process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
        const path = transcriptPath(config, j.session), evidence = path ? transcriptEvidence(path, now) : undefined;
        if (evidence) candidates.push({ ...evidence, source: "transcript" });
      }
      const latest = latestActivity(candidates);
      const sig = progressStep(progressWatch, now,
        { state: liveState, activity: latest?.activity, activityAt: latest?.at, turnStartedAt: fileTime(`${O}.run.sh`) },
        j.progress);
      if (!sig) return;
      const line = `[ORQ AGENT WARN] ${formatProgressWarn(j.title, sig)}`;
      const inboxId = persistProgress({ prefix: O, owner: j.owner, token: j.token, title: j.title }, line, progressSeq++);
      // Another process (the end-of-turn hook, racing this tick) may have already ended the run and superseded its
      // progress events before this one existed to be covered: check again and don't leave it — or notify on it.
      if (existsSync(`${O}.done`)) { supersedeProgress(O); return; }
      if (j.parent) notify(j.parent, line, undefined, inboxId);
    } catch { /* a failed notice never affects the run */ }
  };
  const mt = newMeter();
  rmSync(`${O}.guard`, { force: true }); rmSync(`${O}.meter.json`, { force: true });
  state();
  const fmt = FORMATS[j.format] ?? FORMATS.text;
  let rc = 0, stdout = "", logText = "";
  // State of the worktree before the run, to tell what this run changed (a -R on a dirty tree is not progress).
  const headBefore = j.throwaway ? undefined : git(j.dir, "rev-parse", "HEAD"), statusBefore = j.throwaway ? undefined : git(j.dir, "status", "--porcelain");
  const pre = (): boolean => {
    if (j.throwaway) {
      // A detached review checks out the same commit used to build its diff.
      if (spawnSync("git", ["-C", j.repo, "worktree", "add", "-q", "--detach", j.dir, j.reviewHead ?? "HEAD"], { stdio: "inherit" }).status !== 0) return false;
      try { symlinkSync(realpathSync(join(j.repo, "node_modules")), join(j.dir, "node_modules"), process.platform === "win32" ? "junction" : "dir"); } catch { /* none */ }
    }
    if (j.orqFetches && spawnSync("git", ["-C", j.dir, "fetch", "-q", "origin"], { stdio: "inherit" }).status !== 0)
      console.error("[orq agent] git fetch origin failed; the agent sees the local origin/* refs");
    discardMovedReview(j);
    if (j.promptInDir) {
      copyFileSync(j.prompt, join(j.dir, PF));
      const ex = git(j.dir, "rev-parse", "--git-path", "info/exclude");
      if (ex) {
        const f = resolve(j.dir, ex);
        let cur = ""; try { cur = readFileSync(f, "utf8"); } catch { /* new */ }
        if (!cur.split(/\r?\n/).includes(PF)) { mkdirSync(dirname(f), { recursive: true }); appendFileSync(f, `${PF}\n`); }
      }
    }
    return true;
  };
  let committed = "";
  const post = (answer = "", commit = true) => {
    if (!j.tui) discardMovedReview(j);
    if (j.promptInDir) rmSync(join(j.dir, PF), { force: true });
    if (j.throwaway) dropWorktree(j.repo, j.dir);
    else if (commit && j.orqCommits && existsSync(j.dir) && git(j.dir, "status", "--porcelain")) committed = orqCommit(j.dir, commitMessage(answer, j.title));
  };
  if (j.tui) {
    // The agent's own screen: the terminal is its; answers come from the end-of-turn hook (`--turn`).
    let ended = false, tuiErr: NodeJS.ErrnoException | undefined, stopped: Stop | undefined, memField = "";
    const end = (code: number, killed = false): string => {
      if (ended) return "fail";
      ended = true;
      // The runner is ending: no turn is left pending on a subagent; its own lock, if it's still holding it, too.
      rmSync(`${O}.waiting`, { force: true }); releaseTurnLock(O);
      if (stopped?.reason === "stopped" && finalDone(O)) stopped = undefined; // the turn ended first: keep its result
      post("", stopped?.reason !== "stopped");
      if (stopped) { guardStopped(j, stopped, mt); rmSync(`${O}.pid`, { force: true }); return "fail"; }
      // Closed before any turn ended (or mid follow-up): a failure, so `orq wait` doesn't hang.
      const ok = !killed && /\bstatus=ok\b/.test(existsSync(`${O}.done`) ? readFileSync(`${O}.done`, "utf8") : "");
      if (killed) {
        // SIGKILL & co: whatever an earlier turn wrote, the screen did not end normally.
        const doneText = `status=killed rc=${code}${memField} at=${new Date().toISOString()} agent=${j.agent} mode=tui\n`;
        const inboxId = finishDone(j, "killed", doneText);
        writeDone(O, doneText);
        if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${j.title} status=killed rc=${code}${memField} answer: ${O}.out.md`, undefined, inboxId);
      } else if (!existsSync(`${O}.done`)) {
        const why = tuiErr ? ` reason=spawn:${tuiErr.code ?? "error"}` : "";
        const doneText = `status=fail rc=${code}${why} at=${new Date().toISOString()} agent=${j.agent} mode=tui\n`;
        const inboxId = finishDone(j, "fail", doneText);
        writeDone(O, doneText);
        if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${j.title} status=fail rc=${code}${why} answer: ${O}.out.md`, undefined, inboxId);
      }
      rmSync(`${O}.pid`, { force: true });
      return killed ? "killed" : ok ? "ok" : "fail";
    };
    if (!pre()) rc = 2;
    else if (stopRequested(O, j.unit)) stopped = ON_REQUEST;
    else {
      const env = childEnv(j);
      // Ctrl+C belongs to the agent (it reaches us too, as part of the terminal's foreground group). The screen going
      // away (tab or tmux server closed) still ends the agent and cleans up.
      let child: number | undefined, idleT: NodeJS.Timeout | undefined, guardT: NodeJS.Timeout | undefined, stopT: NodeJS.Timeout | undefined, cpuWatch: { clear: () => void } | undefined;
      let idleClosed = false, notStartedClosed = false;
      let run: ReturnType<typeof watchRun> | undefined;
      process.on("SIGINT", () => { /* the agent's */ });
      // The screen going away or being killed from outside: end the agent, and close the tab too (a dead tab stayed open).
      const gone = () => { if (child) killTree(child, false); end(129); closeOwnTab(j.host); process.exit(0); };
      for (const sig of ["SIGHUP", "SIGTERM"] as NodeJS.Signals[]) process.on(sig, gone);
      let pane = j.host === "tmux" ? (process.env.TMUX_PANE ? `tmux:${process.env.TMUX_PANE}` : undefined) : process.env.HERDR_PANE_ID;
      if (!pane) { try { pane = readFileSync(`${O}.pane`, "utf8").trim(); } catch { /* launcher has not recorded it yet */ } }
      const herdrPane = j.host === "herdr" ? pane : undefined;
      const idleMs = (j.idleCloseMin && !j.keep ? j.idleCloseMin : 0) * 60_000;
      const startTimeoutMin = j.tuiStartTimeoutMin ?? 10, startTimeoutMs = startTimeoutMin * 60_000;
      const startFailMs = (j.idleCloseMin ?? 30) * 60_000;
      const readProbe = (): Probe => ({ screen: pane ? readPane(pane, 40) : undefined, tree: existsSync(j.dir) ? treeState(j.dir) : "" });
      const launchAt = Date.now();
      const before: Probe = startTimeoutMs > 0 ? readProbe() : { screen: undefined, tree: "" };
      rc = await runCapped(j.argv[0], j.argv.slice(1), { cap: j.cap, swap: j.swap, mode: j.mode, unit: j.unit, priority: j.priority, cwd: j.dir, env, quote: true, tty: true,
        onError: (e) => { tuiErr = e; writeFileSync(`${O}.out.md`, spawnFailText(j, e)); },
        onMemKill: (k) => {
          memField = ` ${memKillField(k)}`;
          try { appendFileSync(`${O}.log`, `[orq agent] ${memKillText(k)}\n`); } catch { /* .done still says why */ }
        },
        onSpawn: (c) => {
          child = c.pid;
          if (child) { state({ childPid: child }); cpuWatch = watchCpuBase(child, state); }
          run = watchRun(j, mt, (x) => { meterState = x; state(); }, (s) => {
            stopped ??= s;
            console.log(`[orq agent] ${s.reason}: ${s.why}: stopping the agent`);
            if (child) killTree(child, false);
          }, () => recordProgress("worktree changed", "worktree", true));
          stopT = watchStop(j, (s) => {
            stopped ??= s;
            console.log("[orq agent] stop requested: stopping the agent");
            if (child) killTree(child, false);
          });
          if (j.quotaGuard) guardT = watchQuota(j.quotaGuard, (g) => claudeQuota(g.account, g.dir), (why) => {
            stopped ??= { reason: "quota", why };
            console.log(`[orq agent] account ${j.quotaGuard!.account} at the limit (${why}): stopping the agent`);
            blockAccount(j.quotaGuard!.account, why);
            if (child) killTree(child, false);
          }, GUARD_MS());
          // A finished agent waits for a follow-up forever and holds its memory: after the idle timeout without a new
          // turn, kill it; the normal end below cleans up and closes the tab. "New turn" = .done removed (`-R` typed
          // into the screen removes it) or rewritten (the next end of turn), so idle = .done untouched that long.
          // On herdr the pane's agent status also catches a turn typed straight into the screen (.done only changes
          // when it ends), and a turn whose hook never fired (busy, then quiet, .done not rewritten): that one is
          // signalled from here, tentatively (status=unconfirmed reason=no-hook), with the screen's tail as the answer.
          // herdr shows Claude idle while a subagent runs, so "quiet" also needs no busy marker on the screen and the
          // screen and worktree unchanged. Both hosts detect starts through screen or worktree changes; only herdr
          // has agent status for the missing-hook watch. Each tick shares a probe if both watches need one.
          let currentProbe: Probe | undefined;
          const probe = () => currentProbe ??= readProbe();
          let lastHerdrState: string | undefined;
          const fileStamp = (file: string) => { try { return statSync(file).mtimeMs; } catch { return 0; } };
          let doneStamp = fileStamp(`${O}.done`);
          const w = herdrPane ? hookWatch({ done: `${O}.done`, graceMs: (j.noHookGraceS ?? NO_HOOK_GRACE_S) * 1000, busy: busyRe(j.tuiBusy),
            status: () => { const value = paneStatus(herdrPane); if (value !== lastHerdrState) { lastHerdrState = value; if (value) state({ herdrState: value }); } return value; }, probe }) : undefined;
          let started = false, warned = false;
          const tick = () => {
            const now = Date.now();
            currentProbe = undefined;
            const observed = probe();
            const nextDoneStamp = fileStamp(`${O}.done`);
            if (doneStamp > 0 && nextDoneStamp === 0) state({ role: roleOf(basename(O), Boolean(j.ro), true) });
            doneStamp = nextDoneStamp;
            tuiEvidence(j.format === "claude" ? undefined : observed.screen, observed.tree);
            emitProgress(doneStamp > 0 ? "idle" : lastHerdrState === "blocked" ? "blocked" : "running", now);
            // A claude turn pending on background subagents (`<prefix>.waiting`, written by `turn()`) is still
            // working, not a missing hook — herdr may show it idle while a subagent runs, so the no-hook watch's
            // own signal is skipped for it, though its bookkeeping (busyAt, herdr status) still ticks.
            const waitingAt = fileStamp(`${O}.waiting`), waitingNow = Boolean(waitingAt);
            if (w?.tick(now) && !waitingNow) noHook(j, herdrPane!, doneStamp);
            if (waitingNow) {
              let waiting: { since: string } | undefined;
              try { waiting = JSON.parse(readFileSync(`${O}.waiting`, "utf8")); } catch { /* racing write */ }
              if (waiting && subagentWaitExpired(waiting.since, j.subagentWaitMin ?? SUBAGENT_WAIT_MIN, now)) signalSubagentWait(j, waiting.since);
            }
            if (!started && startTimeoutMs > 0) {
              const current = probe(), screenReadable = before.screen !== undefined && current.screen !== undefined;
              const mtime = (file: string): number => { try { return statSync(file).mtimeMs; } catch { return 0; } };
              started = tuiStarted({ launchAt, busyAt: w?.busyAt, doneAt: mtime(`${O}.done`), hookAt: mtime(`${O}.turns`), waitingAt, before, current });
              // A recovered reader first establishes a baseline; failure needs a later readable snapshot.
              before.screen ??= current.screen;
              const decision = tuiStartDecision({ launchAt, now, timeoutMs: startTimeoutMs, idleMs: startFailMs, started, warned, screenReadable });
              if (decision === "warn") {
                warned = true;
                if (j.parent) notify(j.parent, `[ORQ AGENT WARN] ${j.title} prompt not started after ${startTimeoutMin} min: ${basename(O)}`);
              } else if (decision === "fail") {
                notStartedClosed = true;
                const at = new Date().toISOString();
                writeFileSync(`${O}.out.md`, "The prompt did not start before the configured TUI idle timeout.");
                const doneText = `status=fail rc=0 reason=not-started at=${at} agent=${j.agent} mode=tui\n`;
                const inboxId = finishDone(j, "fail", doneText);
                writeDone(O, doneText);
                if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${j.title} status=fail rc=0 reason=not-started answer: ${O}.out.md`, undefined, inboxId);
                console.log("[orq agent] prompt did not start before the TUI idle timeout; stopping it");
                if (child) killTree(child, false);
                return;
              }
            }
            if (idleExpired(`${O}.done`, idleMs, now, w?.busyAt)) {
              console.log(`[orq agent] no follow-up for ${j.idleCloseMin} min: closing the finished agent`);
              idleClosed = true;
              if (child) killTree(child, false);
              return;
            }
            schedule();
          };
          const progressActive = Boolean(j.progress && (j.progress.quietMin > 0 || j.progress.everyMin > 0));
          // A constant of the run, not of whatever is pending right now: otherwise polling would never start on
          // tmux before the first wait, nor continue once the bound had already fired once.
          const waitingActive = j.format === "claude" && (j.subagentWaitMin ?? SUBAGENT_WAIT_MIN) > 0;
          const schedule = () => {
            const delay = tuiWatchDelay({ hookWatch: Boolean(w), idleMs, startTimeoutMs, started, progressActive, waitingActive });
            if (delay) { idleT = setTimeout(tick, delay); idleT.unref(); }
          };
          schedule();
        } });
      clearTimeout(idleT); clearInterval(guardT); clearInterval(stopT); clearInterval(run?.timer); run?.flush(); cpuWatch?.clear();
      if (idleClosed || notStartedClosed || (stopped?.reason === "stopped" && finalDone(O))) rc = 0; // preserve the written result after intentional shutdown
    }
    const st = end(rc, killedRc(rc)), reason = st === "fail" ? /\breason=(\S+)/.exec(existsSync(`${O}.done`) ? readFileSync(`${O}.done`, "utf8") : "")?.[1] : undefined;
    recorder.flush();
    if (reason === "stopped") rc = 3; // as in .done, not the killed agent's exit code
    clearStop(O, j.unit);
    state({ status: st, rc, end: new Date().toISOString(), ...(reason ? { reason } : {}) });
    console.log(`\n[${j.agent} (TUI) ${"exited"}] ${"answer"}: ${O}.out.md`);
    if (!j.keep) { await sleep(j.closeAfter * 1000); closeOwnTab(j.host); }
    return 0;
  }
  const log = createWriteStream(`${O}.log`);
  let stopped: Stop | undefined;
  let spawnErr: NodeJS.ErrnoException | undefined, memField = "";
  if (!pre()) rc = 2;
  else if (stopRequested(O, j.unit)) stopped = ON_REQUEST;
  else {
    const env = childEnv(j);
    const kmode = resolveMode(j.mode, j.cap);
    let lastLine = "", lastAt = Date.now(), watch: NodeJS.Timeout | undefined, guardT: NodeJS.Timeout | undefined, stopT: NodeJS.Timeout | undefined,
      progressTimer: NodeJS.Timeout | undefined, streams: Promise<unknown> = Promise.resolve(), cpuWatch: { clear: () => void } | undefined;
    let run: ReturnType<typeof watchRun> | undefined;
    const onLine = (l: string, isOut: boolean) => {
      log.write(`${l}\n`); logText += `${l}\n`; lastLine = l; lastAt = Date.now();
      const safe = fmt.show(l);
      if (isOut) recordProgress(logActivity(l) ?? "output", "log");
      if (isOut && j.budget) feed(mt, l);
      if (j.format === "text") { if (isOut) { stdout += `${l}\n`; process.stdout.write(`${l}\n`); } return; }
      if (safe) process.stdout.write(safe);
    };
    try {
      rc = await runCapped(j.argv[0], j.argv.slice(1), {
        cap: j.cap, swap: j.swap, mode: j.mode, unit: j.unit, priority: j.priority, cwd: j.dir, env, quote: true,
        stdio: [j.stdin ? openSync(j.prompt, "r") : "ignore", "pipe", "pipe"],
        onError: (e) => { spawnErr = e; log.write(`[orq agent] could not start ${j.argv[0]}: ${e.message}\n`); },
        onMemKill: (k) => { memField = ` ${memKillField(k)}`; log.write(`[orq agent] ${memKillText(k)}\n`); },
        onSpawn: (c) => {
          const kill = () => {
            if (kmode === "kernel") spawnSync("systemctl", ["--user", "stop", `${j.unit}.scope`], { stdio: "ignore" });
            else if (c.pid) killTree(c.pid);
          };
          if (c.pid) { state({ childPid: c.pid }); cpuWatch = watchCpuBase(c.pid, state); }
          run = watchRun(j, mt, (x) => { meterState = x; state(); }, (s) => {
            stopped ??= s;
            log.write(`[orq agent] ${s.reason}: ${s.why}: stopping the agent\n`);
            kill();
          }, () => recordProgress("worktree changed", "worktree", true));
          stopT = watchStop(j, (s) => {
            if (c.exitCode !== null || c.signalCode !== null) return; // it ended by itself just now: keep its result
            stopped ??= s;
            log.write("[orq agent] stop requested: stopping the agent\n");
            kill();
          });
          // A headless run's own tick for policy.progress: independent of the budget/meter guard above (every
          // agent, any format, is covered, not only the ones a readable stream lets watchRun tick for).
          if (j.progress && (j.progress.quietMin > 0 || j.progress.everyMin > 0)) {
            progressTimer = setInterval(() => emitProgress("running"), TICK_MS());
            progressTimer.unref();
          }
          if (j.quotaGuard) guardT = watchQuota(j.quotaGuard, (g) => claudeQuota(g.account, g.dir), (why) => {
            stopped ??= { reason: "quota", why };
            log.write(`[orq agent] account ${j.quotaGuard!.account} at the limit (${why}): stopping the agent\n`);
            blockAccount(j.quotaGuard!.account, why);
            kill();
          }, GUARD_MS());
          streams = Promise.all([lines(c.stdout, (l) => onLine(l, true)), lines(c.stderr, (l) => onLine(l, false))]);
          // OpenCode sometimes doesn't exit after its final event (helpers hold the pipe): stop it after 30 s of quiet.
          if (fmt.idle) watch = setInterval(() => {
            if (!fmt.idle!(lastLine) || Date.now() - lastAt < 30_000) return;
            console.log("[orq agent] the agent finished but did not exit; stopping it");
            clearInterval(watch);
            if (kmode === "kernel") spawnSync("systemctl", ["--user", "stop", `${j.unit}.scope`], { stdio: "ignore" });
            else if (c.pid) killTree(c.pid);
          }, 10_000);
        },
      });
    } finally { clearInterval(watch); clearInterval(guardT); clearInterval(stopT); clearInterval(run?.timer); clearInterval(progressTimer); cpuWatch?.clear(); }
    // Exit 0 after a SIGKILL or taskkill /F: it had already finished. A kernel-capped run gets a SIGTERM first and may exit 0 on it.
    if (stopped?.reason === "stopped" && rc === 0 && kmode !== "kernel") stopped = undefined;
    await Promise.race([streams, sleep(5000)]);
    run?.flush();
    recorder.flush();
  }
  await new Promise((r) => log.end(r));
  const res = fmt.finish(logText, stdout);
  post(j.answer === "file" ? (existsSync(`${O}.out.md`) ? readFileSync(`${O}.out.md`, "utf8") : "") : res.answer ?? "", stopped?.reason !== "stopped");
  if (committed) res.answer = `${res.answer ?? ""}\n## Commit (by orq)\n${committed}\n`;
  const scope = j.scopeNote ? `\n## Review scope (by orq)\n${j.scopeNote}\n` : "";
  if (scope) res.answer = `${res.answer ?? ""}${scope}`;
  // Denied commands do not sink a write run that did work: keep the diff and report ok with the denied list in the answer.
  let recovered = false;
  if (res.denied?.length && !j.ro && !j.throwaway && existsSync(j.dir)) {
    const status = git(j.dir, "status", "--porcelain"), head = git(j.dir, "rev-parse", "HEAD");
    if (status !== statusBefore || head !== headBefore) {
      const stat = (headBefore && git(j.dir, "diff", "--stat", headBefore)) || status || `HEAD ${headBefore?.slice(0, 7)} -> ${head?.slice(0, 7)}`;
      recovered = true;
      res.answer = `${res.answer ?? ""}\n## Worktree\nSome commands were denied, but the worktree changes are kept (review them before accepting):\n\`\`\`\n${stat}\n\`\`\`\n`;
    } else res.answer = `${res.answer ?? ""}\nNo changes were made in the worktree.\n`;
  }
  // Out of quota: not a code failure. Learn the model's bucket (orq quota / pick see it) and say why, so the conductor re-picks.
  if (res.exhausted) {
    const model = argvModel(j.argv);
    let until = "";
    if (res.exhausted.secs !== undefined) {
      const at = Date.now() + res.exhausted.secs * 1000;
      if (model) learnExhausted("antigravity", model, res.exhausted.secs, agyToken()?.acct);
      until = ` ${"until"} ${humanReset(Math.floor(at / 1000))} (${new Date(at).toISOString()})`;
    }
    res.answer = `quota exhausted: ${model ?? j.agent}${until}\n\n${res.exhausted.message}\n`;
    res.rc = res.rc || 3;
  }
  if (j.answer !== "file") writeFileSync(`${O}.out.md`, res.answer ?? "");
  else if (committed || scope) appendFileSync(`${O}.out.md`, `${committed ? `\n## Commit (by orq)\n${committed}\n` : ""}${scope}`);
  // The agent never started: say why in the answer (the conductor reads it) instead of leaving it empty.
  if (spawnErr) writeFileSync(`${O}.out.md`, spawnFailText(j, spawnErr));
  const sid = j.fromLog ? new RegExp(j.fromLog, "m").exec(logText)?.[1] : res.session ?? j.session;
  if (sid) writeFileSync(`${O}.id`, `${sid}\n`);
  if (rc === 0 && res.rc && !recovered) rc = res.rc;
  // A review tool exits non-zero on findings: an ok_exit code is a verdict (rc stays in .done), not a failure.
  let verdict = rc === 0 || (j.okExit ?? []).includes(rc);
  if (j.filter && verdict) {
    const f = spawnSync("sh", ["-c", j.filter], { cwd: j.dir, env: pwdEnv(process.env, j.dir), input: readFileSync(`${O}.out.md`, "utf8"), encoding: "utf8", maxBuffer: 1 << 30 });
    if (f.status === 0) writeFileSync(`${O}.out.md`, f.stdout);
    else { appendFileSync(`${O}.log`, `[orq agent] filter failed (exit ${f.status}): ${f.stderr}\n`); verdict = false; }
  }
  let answer = ""; try { answer = readFileSync(`${O}.out.md`, "utf8"); } catch { /* none */ }
  // A reviewer whose answer says nothing was reviewed (agents.<name>.no_review) is not a verdict either: pick's
  // fallback and the conductor must see it as not run, same as a whitespace-only answer.
  const noReview = noReviewMatch(j.noReview, answer);
  // killed (SIGKILL, memory cap...) is its own status: never ok, even if an ok_exit list or a leftover answer says otherwise.
  const noVerdict = !spawnErr && Boolean(j.review) && verdict && !noReview && /\S/.test(answer) && !hasVerdict(answer);
  const st = spawnErr ? "fail" : killedRc(rc) ? "killed" : verdict && !noReview && !noVerdict && /\S/.test(answer) ? "ok" : "fail"; // whitespace-only answer = failure
  // Why a run failed with nothing in rc to say so (a failed filter, an empty or no-review answer, no verdict).
  const why = spawnErr ? ` reason=spawn:${spawnErr.code ?? "error"}` : st !== "fail" ? "" : !verdict ? (rc === 0 ? " reason=filter" : "")
    : noReview ? " reason=no-review" : noVerdict ? " reason=no-verdict" : !/\S/.test(answer) ? " reason=empty" : "";
  const flags = guardFlags(j, writeRefs(j, answer, headBefore));
  if (stopped) {
    guardStopped(j, stopped, mt);
    rmSync(`${O}.pid`, { force: true });
    clearStop(O, j.unit);
    state({ status: "fail", rc: 3, end: new Date().toISOString(), reason: stopped.reason });
    if (j.host !== "plain" && !j.keep) { await sleep(j.closeAfter * 1000); closeOwnTab(j.host); }
    return 0;
  }
  const deniedField = res.denied?.length ? ` denied=${encodeDeniedCommands(res.denied)}` : "";
  const done = `status=${st} rc=${rc}${why}${memField}${flags}${deniedField}${freshDone(j)} at=${new Date().toISOString()} agent=${j.agent}`;
  const next = st === "fail" && j.retry && j.retry.left > 0 && !stopRequested(O, j.unit) ? retryReview(j, done) : undefined;
  if (next) {
    state({ status: st, rc, end: new Date().toISOString(), reason: "retried" });
    console.log(`\n[${j.agent} ${"finished"}: exit ${rc} status=${st}] ${"retrying with"} ${next}`);
    if (j.host !== "plain" && !j.keep) { await sleep(j.closeAfter * 1000); closeOwnTab(j.host); }
    return 0;
  }
  const inboxId = finishDone(j, st, `${done}\n`);
  writeDone(O, `${done}\n`);
  rmSync(`${O}.pid`, { force: true });
  clearStop(O, j.unit);
  state({ status: st, rc, end: new Date().toISOString(), ...(why ? { reason: why.slice(8) } : {}) });
  if (j.parent) notify(j.parent, herdrDoneLine(j.title, done, `${O}.out.md`), undefined, inboxId);
  console.log(`\n[${j.agent} ${"finished"}: exit ${rc} status=${st}] ${"answer"}: ${O}.out.md`);
  if (j.host !== "plain" && !j.keep) { await sleep(j.closeAfter * 1000); closeOwnTab(j.host); }
  return 0;
}
