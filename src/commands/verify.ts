// orq verify — tests related to what changed in a worktree (port of herdr-verify), run by the conductor and not by the
// child (the child hits its 4 GB cap with jest/vitest). Any runner: the repo's test command (src/testrun.ts); one
// that can't pick the related tests runs the whole suite. One suite at a time on the machine (the "verify" queue,
// machine.test_slots) under its own memory cap (machine.test_mem_max, or $VERIFY_MEM_MAX). Returns at once: the run goes
// to a herdr tab, a tmux window or the background (src/terminal.ts); -x runs it here, in the foreground.
//   output: <prefix>.txt — NEW failures and failures that already exist on the base; <prefix>.done "status=ok|fail new=N"
//   ("status=ok|fail split=none" for a command that writes no report: its exit code alone).
//   load errors and empty whole-suite reports fail with reason=load-error|no-tests.
//   Reports with per-file data also fail with reason=new-test-not-run for changed test files with no executed cases.
//   Each test command has a machine.test_timeout_min wall-time limit; a timed-out branch run is split=none and fails.
//   load errors and unrun files are listed in .done as load-error=<files> and not-run=<files>.
//   On-demand base check: only if an assertion fails, the SAME test files run in a
//   temporary worktree at origin/<base> (fetched right then); whatever fails there is pre-existing.
// Exit 5 = the issue belongs to another conductor: nothing started (not checked with -x).
// Same protocol as orq agent: `orq wait <prefix>`, or "[HERDR-AGENT DONE] verify <repo> ..." in the conductor's herdr pane.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "../spawn.js";
import { conductorIdentity, NOT_OWNER, renewConductor } from "./claim.js";
import { workerEnv } from "../conductor-id.js";
import { getPath, loadConfig } from "../config.js";
import { ackIssue } from "../inbox.js";
import { ackPrefix } from "../notice.js";
import { pwdEnv } from "../process.js";
import { falsePassClaims } from "../run-guard.js";
import { type Ctx, dropWorktree, expandCmd, git, inJob, isTestFile, launchJob, linkModules, runSuite, type TestCmd, testCap, testCommand, testTimeoutMin, type TestJob, today }
  from "../testrun.js";

export const USAGE = "orq verify -w <workspace> -r <repo> -d <worktree> -b <base> -o <prefix> [-g group] [-x] [--red-green|--no-red-green]   tests of the diff, new vs pre-existing failures";

export async function verify(argv: string[]): Promise<number> {
  if (argv[0] === "--run") return run(JSON.parse(readFileSync(argv[1], "utf8")) as TestJob);
  const o: Record<string, string> = {};
  let here = false, redGreen: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-x") here = true;
    else if (a === "--red-green") redGreen = true;
    else if (a === "--no-red-green") redGreen = false;
    else if (/^-[wrdbog]$/.test(a) && i + 1 < argv.length) o[a[1]] = argv[++i];
    else { console.error(USAGE); return 2; }
  }
  for (const f of "wrdbo") if (!o[f]) { console.error(`${"missing"} -${f}\n${USAGE}`); return 2; }
  const out = resolve(o.o), ws = resolve(o.w);
  renewConductor(ws); // best effort: keeps this conductor's lease fresh on every launch
  const stale = [`${out}.done`, `${out}.txt`, `${out}.design.txt`];
  const ack = () => {
    ackPrefix(out); // re-running the tests of an issue: its failure notices were seen
    ackIssue(ws, basename(dirname(out)), conductorIdentity().me);
  };
  // Title "<ID> verify <repo>" (ID = the prefix's folder, .orquestra/<ID>/) so closing the issue finds the tab.
  const j = { cmd: "verify" as const, title: `${basename(dirname(out))} verify ${o.r}`, ws, repo: o.r, wt: resolve(o.d), base: o.b, out, redGreen };
  const { cfg } = loadConfig(j.ws);
  if (here) {
    mkdirSync(dirname(out), { recursive: true });
    ack();
    for (const f of stale) rmSync(f, { force: true });
    return run({ ...j, parent: process.env.HERDR_NOTIFY_PANE ?? "", host: "plain", closeAfter: 0, keep: true });
  }
  const where = await launchJob(cfg, j, o.g || "agents", stale, ack);
  if (where === undefined) return NOT_OWNER;
  console.log(`[orq verify] ${j.title} → ${where}`);
  return 0;
}

async function run(j: TestJob): Promise<number> {
  const O = j.out, R = j.repo, B = j.base, WT = j.wt;
  const { cfg } = loadConfig(j.ws);
  let NEW = 0, claims: string[] = [], split = true, reason = "", loadErrors: string[] = [], notRun: string[] = [], redGreenFields = "";
  return inJob(j, `verify ${basename(dirname(O))} ${R}`, Number(getPath(cfg, "machine.test_slots") ?? 1), async (c) => {
    const diff = git(WT, "diff", "--name-only", "--diff-filter=d", `origin/${B}...HEAD`);
    if (diff === undefined) throw new Error(`git diff against origin/${B} failed in ${WT}`);
    const changedFiles = diff.split(/\r?\n/).filter(Boolean);
    runDesignMetrics(cfg, R, WT, B, changedFiles, O);
    const tc = testCommand(cfg, R, WT);
    if (typeof tc === "string") throw new Error(tc);
    const files = changedFiles.filter((f) => tc.ext.test(f));
    const changedTests = changedFiles.filter((f) => isTestFile(tc, f));
    const timeoutMin = testTimeoutMin(cfg);
    const policy = ((cfg.policy as Record<string, unknown> | undefined)?.verify as Record<string, unknown> | undefined)?.red_green === "fix";
    const redGreen = j.redGreen ?? (policy && isBugFix(WT, B, String(getPath(cfg, "git.branch_prefix") ?? "")));
    const runRedGreen = async (normal?: Awaited<ReturnType<typeof runSuite>>): Promise<boolean> => {
      if (!redGreen) return true;
      if (!changedTests.length) {
        redGreenFields = " red-green=skipped reason=no-tests";
        writeFileSync(`${O}.txt`, `${readFileSync(`${O}.txt`, "utf8")}\n## Red-green\nSkipped: no changed test files.\n`);
        return true;
      }
      if (!tc.files) {
        redGreenFields = " red-green=skipped reason=no-report";
        writeFileSync(`${O}.txt`, `${readFileSync(`${O}.txt`, "utf8")}\n## Red-green\nSkipped: runner cannot report selected test files.\n`);
        return true;
      }
      const result = await redGreenCheck(j, c, tc, changedFiles, changedTests, cap, timeoutMin, normal);
      if (result.timedOut) { split = false; reason = "timeout"; }
      redGreenFields = result.fields;
      writeFileSync(`${O}.txt`, `${readFileSync(`${O}.txt`, "utf8")}\n## Red-green\n${result.text}\n`);
      if (result.timedOut) return false;
      if (result.failed.length) {
        reason = "test-does-not-catch-bug";
        redGreenFields = ` not-catch=${result.failed.map((f) => encodeURIComponent(f).replace(/%2F/gi, "/")).join(",")}`;
        NEW = result.failed.length;
        return false;
      }
      return true;
    };
    const head = git(WT, "rev-parse", "--short", "HEAD") ?? "?";
    if (!files.length && !changedTests.length) {
      writeFileSync(`${O}.txt`, `# verify ${R} ${head}: no ${tc.what ? `${tc.what} ` : ""}file changed relative to origin/${B}\n`);
      return await runRedGreen();
    }
    const cap = testCap(cfg);
    // The tests related to the diff when the runner can tell them; else the whole suite.
    const mode = tc.related ? "related" : "all";
    const selected = mode === "related" ? [...new Set([...files, ...changedTests])] : [];
    const mine = await runSuite(WT, tc, mode, selected, cap, c, timeoutMin);
    const scope = mode === "related" ? `related to ${selected.length} changed files` : `of the whole suite (${tc.name}; ${files.length} changed files)`;
    if (mine.timedOut) {
      split = false; reason = "timeout";
      const text = [`# verify ${R} ${head} ${today()}: tests did not finish within ${timeoutMin} min and were stopped`,
        `# tests ${scope}`, "", "## Last output", ...(mine.output.length ? mine.output : ["(no output)"])].join("\n") + "\n";
      writeFileSync(`${O}.txt`, text); process.stdout.write(text);
      return false;
    }
    if (!mine.reported) {
      // No report to read: the exit code alone decides, with no new vs pre-existing split.
      split = false;
      if (mine.code !== 0) claims = falsePassClaims(dirname(O), git(WT, "rev-parse", "HEAD") ?? "", basename(O));
      const text = [`# verify ${R} ${head} ${today()}: tests ${scope}`, `# split: none — the test command writes no report ({report}); exit code ${mine.code}`,
        "", mine.code === 0 ? "## Passed" : `## Failed: see the output in ${O}.log`,
        ...(claims.length ? ["", `## Answers that said the tests pass on this commit`, ...claims.map((c) => `${c}.out.md`)] : [])].join("\n") + "\n";
      writeFileSync(`${O}.txt`, text);
      process.stdout.write(text);
      return mine.code === 0 && await runRedGreen();
    }
    if (!mine.failed) {
      c.say(`no test report in ${WT} (did the runner die? see ${O}.log)`);
      throw new Error("the test run failed");
    }
    if (mine.loadErrors?.length) {
      loadErrors = mine.loadErrors;
      NEW = loadErrors.length;
      reason = "load-error";
      const text = [`# verify ${R} ${head} ${today()}: could not load selected test files`, "", "## Could not load", ...loadErrors].join("\n") + "\n";
      writeFileSync(`${O}.txt`, text);
      process.stdout.write(text);
      return false;
    }
    if (mine.perFile) notRun = changedTests.filter((f) => (mine.fileCounts?.[f] ?? 0) === 0);
    if (notRun.length) {
      reason = "new-test-not-run";
      NEW = notRun.length;
      const text = [`# verify ${R} ${head} ${today()}: changed test files did not run`, `# tests ${scope}`, "", "## Not run", ...notRun].join("\n") + "\n";
      writeFileSync(`${O}.txt`, text);
      process.stdout.write(text);
      return false;
    }
    const reportNote = mine.perFile ? [] : ["# The runner report has no per-file data, so unrun tests can't be detected."];
    // A related run may rightly find no test for the diff; the whole suite with none means nothing ran.
    if (mode === "all" && mine.total === 0) {
      reason = "no-tests";
      const text = [`# verify ${R} ${head} ${today()}: no tests ran`, `# tests ${scope}`, ...reportNote,
        "", "## Could not verify", "The report contained zero tests."].join("\n") + "\n";
      writeFileSync(`${O}.txt`, text);
      process.stdout.write(text);
      return false;
    }
    const failed = mine.failed;
    let baseFailed: string[] = [], baseInfo = "no failure on the branch: base not checked";
    if (failed.length) baseInfo = await onBase(j, c, tc, failed, cap, timeoutMin, (f) => { baseFailed = f; });
    const newList = failed.filter((f) => !baseFailed.includes(f)), oldList = failed.filter((f) => baseFailed.includes(f));
    NEW = newList.length;
    // An answer that said the tests pass on this very commit: flagged now, not only in orq stats later.
    if (NEW) claims = falsePassClaims(dirname(O), git(WT, "rev-parse", "HEAD") ?? "", basename(O));
    const text = [`# verify ${R} ${head} ${today()}: ${mine.total} tests ${scope}`, `# base: ${baseInfo}`, ...reportNote,
      "", `## New failures (${NEW})`, ...(newList.length ? newList : ["none"]),
      "", `## Already failing on origin/${B}`, ...(oldList.length ? oldList : ["none"]),
      ...(claims.length ? ["", `## Answers that said the tests pass on this commit`, ...claims.map((c) => `${c}.out.md`)] : [])].join("\n") + "\n";
    writeFileSync(`${O}.txt`, text);
    process.stdout.write(text);
    return NEW === 0 && await runRedGreen(mine);
  }, (st) => {
    const f = `status=${st}${split ? ` new=${NEW}` : " split=none"}${reason ? ` reason=${reason}` : ""}`
      + (loadErrors.length ? ` load-error=${loadErrors.map((f) => encodeURIComponent(f).replace(/%2F/gi, "/")).join(",")}` : "")
      + (notRun.length ? ` not-run=${notRun.map((f) => encodeURIComponent(f).replace(/%2F/gi, "/")).join(",")}` : "") + redGreenFields
      + (claims.length ? ` claimed-pass=${claims.join(",")}` : "");
    return { fields: f, notice: `verify ${R} ${f} answer: ${O}.txt` };
  });
}

/** Detects fix branches and Conventional Commit fix subjects for policy.verify.red_green. */
export function isBugFix(wt: string, base: string, branchPrefix = ""): boolean {
  const branch = git(wt, "symbolic-ref", "--short", "HEAD") ?? "";
  const local = branchPrefix && branch.startsWith(branchPrefix) ? branch.slice(branchPrefix.length) : branch;
  if (local.startsWith("fix/")) return true;
  const subjects = git(wt, "log", "--format=%s", `origin/${base}..HEAD`) ?? "";
  return subjects.split(/\r?\n/).some((s) => /^fix(?:\([^)]+\))?:/.test(s));
}

async function redGreenCheck(j: TestJob, c: Ctx, tc: TestCmd, changedFiles: string[], changedTests: string[],
  cap: ReturnType<typeof testCap>, timeoutMin: number, normal?: Awaited<ReturnType<typeof runSuite>>): Promise<{ fields: string; text: string; failed: string[]; timedOut: boolean }> {
  const repo = join(j.ws, j.repo), temp = join(j.ws, ".worktrees", `verify-red-green-${j.repo}-${process.pid}`);
  mkdirSync(join(j.ws, ".worktrees"), { recursive: true });
  const head = git(j.wt, "rev-parse", "HEAD");
  if (!head) throw new Error("could not resolve branch HEAD for red-green");
  if (git(repo, "worktree", "add", "-q", "--detach", temp, head) === undefined) {
    dropWorktree(repo, temp);
    git(repo, "worktree", "prune");
    throw new Error("could not create red-green worktree");
  }
  const drop = () => { dropWorktree(repo, temp); git(repo, "worktree", "prune"); };
  c.cleanup.push(drop);
  try {
    linkModules(repo, temp);
    const nonTests = changedFiles.filter((f) => !isTestFile(tc, f));
    for (const file of nonTests) {
      if (git(repo, "cat-file", "-e", `origin/${j.base}:${file}`) !== undefined) {
        if (git(temp, "restore", `--source=origin/${j.base}`, "--worktree", "--", file) === undefined)
          throw new Error(`could not restore ${file} from origin/${j.base}`);
      } else rmSync(join(temp, file), { force: true, recursive: true });
    }
    const red = await runSuite(temp, tc, "files", changedTests, cap, c, timeoutMin);
    if (red.timedOut) return { fields: " red-green=fail", text: [`RED: timed out after ${timeoutMin} min`, "", "## Last output", ...(red.output.length ? red.output : ["(no output)"])].join("\n"), failed: [], timedOut: true };
    if (!red.reported) return { fields: " red-green=skipped reason=no-report", text: "Skipped: runner did not produce a test report.", failed: [], timedOut: false };
    if (!red.perFile) return { fields: " red-green=skipped reason=no-report", text: "Skipped: runner report has no per-file data.", failed: [], timedOut: false };
    const redFailures = red.loadErrors?.length ? red.loadErrors : red.failed ?? [];
    const reusable = normal && !normal.loadErrors?.length && !(normal.failed?.length) ? normal : undefined;
    const green = reusable ?? await runSuite(j.wt, tc, "files", changedTests, cap, c, timeoutMin);
    if (green.timedOut) return { fields: " red-green=fail", text: [`GREEN: timed out after ${timeoutMin} min`, "", "## Last output", ...(green.output.length ? green.output : ["(no output)"])].join("\n"), failed: [], timedOut: true };
    if (!green.reported) return { fields: " red-green=skipped reason=no-report", text: "Skipped: runner did not produce a test report.", failed: [], timedOut: false };
    const greenFailures = green.loadErrors?.length ? green.loadErrors : green.failed ?? [];
    if (!redFailures.length) return { fields: ` not-catch=${changedTests.map((f) => encodeURIComponent(f).replace(/%2F/gi, "/")).join(",")}`,
      text: `RED: passed (${red.total} tests)\nGREEN: ${greenFailures.length ? `failed (${greenFailures.join(", ")})` : "passed"}`,
      failed: changedTests, timedOut: false };
    if (greenFailures.length) return { fields: "", text: `RED: failed as expected (${redFailures.join(", ")})\nGREEN: failed (${greenFailures.join(", ")})`, failed: [], timedOut: false };
    return { fields: " red-green=ok", text: `RED: failed as expected (${redFailures.join(", ")})\nGREEN: passed`, failed: [], timedOut: false };
  } finally {
    c.cleanup.splice(c.cleanup.indexOf(drop), 1);
    drop();
  }
}

/** Runs the optional design report command on the changed paths only; its output is an attachment beside verify's tests. */
function runDesignMetrics(cfg: Record<string, unknown>, repo: string, wt: string, base: string, files: string[], out: string): void {
  const policy = (((cfg.policy as Record<string, unknown> | undefined)?.review as Record<string, unknown> | undefined)?.design);
  const repos = cfg.repos as Record<string, Record<string, unknown>> | undefined;
  const command = repos?.[repo]?.design;
  if (policy !== "suggest" || command === undefined) return;
  const target = `${out}.design.txt`;
  const save = (text: string) => { writeFileSync(target, text); console.log(`[orq verify] ${repo} design metrics → ${target}`); };
  const head = git(wt, "rev-parse", "--short", "HEAD") ?? "?";
  const prefix = [`# design metrics ${repo} ${head}`, `# scope: ${files.length} changed file(s) against origin/${base}`, "", "## Changed files", ...(files.length ? files : ["none"])];
  if (typeof command !== "string" || !command.trim()) {
    save([...prefix, "", "## Command", `Invalid configuration: repos.${repo}.design must be a non-empty command string.`].join("\n") + "\n");
    return;
  }
  if (!files.length) {
    save([...prefix, "", "## Report", "No changed files; the metrics command was skipped."].join("\n") + "\n");
    return;
  }
  if (!command.includes("{files}")) {
    save([...prefix, "", "## Command", `Skipped: repos.${repo}.design must pass the changed paths with {files}.`].join("\n") + "\n");
    return;
  }
  const argv = expandCmd(command, files, "");
  const result = argv.length ? spawnSync(argv[0], argv.slice(1), { cwd: wt, env: pwdEnv(workerEnv(process.env, process.env.HERDR_PANE_ID), wt), encoding: "utf8", maxBuffer: 1 << 27 }) : undefined;
  const output = [result?.stdout?.trimEnd(), result?.stderr?.trimEnd()].filter(Boolean).join("\n");
  const status = result?.error ? `error: ${result.error.message}` : `exit ${result?.status ?? 1}`;
  save([...prefix, "", `## Report (${status})`, output || "No output."].join("\n") + "\n");
}

/**
 * The failing tests again, on a fresh origin/<base> in a temporary worktree: only their files when the command can run
 * given files and every failure has one (those that exist there); else the whole suite.
 */
async function onBase(j: TestJob, c: Ctx, tc: TestCmd, failed: string[], cap: ReturnType<typeof testCap>, timeoutMin: number, set: (f: string[]) => void): Promise<string> {
  const REPO = join(j.ws, j.repo), B = j.base, BWT = join(j.ws, ".worktrees", `verifybase-${j.repo}-${process.pid}`);
  if (git(REPO, "fetch", "-q", "origin", B) === undefined)
    c.say(`WARNING: fetching origin/${B} failed; using the local origin/${B}`);
  mkdirSync(join(j.ws, ".worktrees"), { recursive: true });
  if (git(REPO, "worktree", "add", "-q", "--detach", BWT, `origin/${B}`) === undefined)
    return `WARNING: could not create a worktree at origin/${B}; every failure counts as new`;
  const drop = () => dropWorktree(REPO, BWT);
  c.cleanup.push(drop);
  try {
    linkModules(REPO, BWT);
    const sha = git(REPO, "rev-parse", "--short", `origin/${B}`) ?? "?";
    const byFile = !!tc.files && failed.every((f) => f.includes(" :: "));
    const files = byFile ? [...new Set(failed.map((f) => f.replace(/ :: .*/, "")))].filter((f) => existsSync(join(BWT, f))) : [];
    const info = byFile ? `${files.length} failing file(s) run on origin/${B} ${sha}` : `whole suite run on origin/${B} ${sha}`;
    if (byFile && !files.length) return info;
    const base = await runSuite(BWT, tc, byFile ? "files" : "all", files, cap, c, timeoutMin);
    if (base.timedOut) return `WARNING: the base run timed out after ${timeoutMin} min; every failure counts as new`;
    if (!base.failed) return `WARNING: the base run failed (see ${j.out}.log); every failure counts as new`;
    set(base.failed);
    return info;
  } finally {
    c.cleanup.splice(c.cleanup.indexOf(drop), 1);
    drop();
  }
}
