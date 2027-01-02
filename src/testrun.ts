/**
 * Test runs for `orq verify` / `orq baseline`: resolves the repo's test command (repos.<repo>.test,
 * or detected from package.json), runs it under the test memory cap (src/process.ts), and reads its
 * report — JUnit XML or jest/vitest JSON — into "<file relative to the repo> :: <full test name>" lines.
 * A command with no {report} is judged by its exit code only. Also holds the background job both
 * share: launch on a TerminalHost, queue, .pid/.done, notify.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
  type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "./spawn.js";
import { conductorIdentity, dispatchAsOwner } from "./commands/claim.js";
import { answerPath, formatDoneLine } from "./commands/wait.js";
import { workerEnv } from "./conductor-id.js";
import { type Obj } from "./config.js";
import { writeAtomic } from "./fsutil.js";
import { persistDone, persistProgress, supersedeProgress, writeDone } from "./inbox.js";
import { acquire, release } from "./lock.js";
import { handoffFile, isLoud, notify } from "./notice.js";
import { killTree, type MemMode, parseSize, runCapped } from "./process.js";
import { formatProgressWarn, logActivity, progressPolicy, progressStep, type ProgressPolicy, type ProgressWatchState } from "./progress.js";
import { closeOwnTab, detectHost, type Host, launch } from "./terminal.js";
import { stopWorktreeProcesses } from "./worktree-processes.js";

export const JS_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

export const git = (dir: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** "related" = tests related to these changed sources, "files" = these test files, "all" = the whole suite. */
export type Mode = "related" | "files" | "all";

/**
 * A repo's test command: one template per mode (placeholders {files} and {report}); a mode without a template isn't
 * offered (verify then runs the whole suite). `ext`: the changed files that call for a run, `what` names them.
 */
export interface TestCmd { name: string; all: string; files?: string; related?: string; ext: RegExp; what: string }

const JS = { ext: JS_EXT, what: "JS/TS" };
const jestOut = "--json --outputFile={report} --maxWorkers=2 --workerIdleMemoryLimit=1G";
const vitestOut = "--reporter=json --outputFile={report} --maxWorkers=2";
const nodeOut = "--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination={report}";

/** Built-in commands, by runner. jest and vitest keep their JSON report; the others write JUnit XML. */
export const PRESETS: Record<string, Omit<TestCmd, "name">> = {
  vitest: { ...JS, related: `vitest related {files} --run --passWithNoTests ${vitestOut}`,
    files: `vitest run {files} --run --passWithNoTests ${vitestOut}`, all: `vitest run ${vitestOut}` },
  jest: { ...JS, related: `jest --findRelatedTests {files} --passWithNoTests ${jestOut}`,
    files: `jest --runTestsByPath {files} --passWithNoTests ${jestOut}`, all: `jest ${jestOut}` },
  bun: { ...JS, files: "bun test {files} --reporter=junit --reporter-outfile={report}", all: "bun test --reporter=junit --reporter-outfile={report}" },
  node: { ...JS, files: `node --test ${nodeOut} {files}`, all: `node --test ${nodeOut}` },
  pytest: { ext: /\.py$/, what: "Python", files: "pytest -o junit_family=xunit1 --junitxml={report} {files}",
    all: "pytest -o junit_family=xunit1 --junitxml={report}" },
  go: { ext: /\.go$/, what: "Go", all: "gotestsum --junitfile {report} -- ./..." },
};

/** Whether a changed path is conventionally a test file for the selected runner. */
export function isTestFile(tc: TestCmd, file: string): boolean {
  const path = file.replace(/\\/g, "/");
  const name = path.slice(path.lastIndexOf("/") + 1);
  const python = /^(?:test_.*|.*_test)\.py$/i.test(name);
  const go = /_test\.go$/i.test(name);
  if (tc.name === "pytest") return python;
  if (tc.name === "go") return go;
  const js = JS_EXT.test(name) && /(?:[._]test|\.spec)\.[^.]+$/i.test(name);
  return tc.ext.test(file) && (js || (tc.name === "custom" && (python || go)));
}

/** The runner in a package.json "test" script (vitest first, as herdr-verify did). */
export function detect(dir: string): { preset?: string; script: string; wholeSuite?: boolean } {
  let script = "";
  try { script = String(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts?.test ?? ""); } catch { /* none */ }
  const nodeTest = /\bnode\b[^&|;]*\s--test\b/.test(script);
  const chained = /&&|\|\||;/.test(script);
  const argv = tokens(script).map((t) => t.v), testAt = argv.indexOf("--test");
  const plainNode = argv[0] === "node" && testAt > 0 && !chained
    && !argv.slice(testAt + 1).some((arg) => /(?:^|[\\/])(?:dist|build|out|lib)[\\/]/.test(arg));
  const preset = script.includes("vitest") ? "vitest" : script.includes("jest") ? "jest" : /\bbun test\b/.test(script) ? "bun"
    : nodeTest && plainNode ? "node" : undefined;
  return { preset, script, ...(nodeTest && !plainNode ? { wholeSuite: true } : {}) };
}

const CONFIG_RUNNERS: { preset: string; files: string[] }[] = [
  { preset: "vitest", files: ["vitest.config.ts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs"] },
  { preset: "jest", files: ["jest.config.ts", "jest.config.js", "jest.config.mjs", "jest.config.cjs", "jest.config.json"] },
  { preset: "bun", files: ["bun.lockb", "bun.lock"] },
  { preset: "pytest", files: ["pytest.ini"] },
  { preset: "go", files: ["go.mod"] },
];

/**
 * A preset guessed from config files alone, for repos with no "test" script to read (e.g. no package.json): a
 * vitest/jest config, a bun lockfile, pytest.ini or a pyproject.toml with a pytest section/dependency, go.mod.
 * Used only by setup-repos' workspace table, not by `detect`/`testCommand` — it must not change `orq verify` behavior.
 */
export function detectByConfig(dir: string): string | undefined {
  for (const { preset, files } of CONFIG_RUNNERS) if (files.some((f) => existsSync(join(dir, f)))) return preset;
  try {
    if (/\[tool\.pytest\b|["']pytest["']/.test(readFileSync(join(dir, "pyproject.toml"), "utf8"))) return "pytest";
  } catch { /* none */ }
  return undefined;
}

/**
 * The test command for `repo` (checked out in `dir`): repos.<repo>.test from the config — a preset name, a command
 * template, or a table { preset, all, files, related, ext } — else the runner detected from package.json. A string
 * is an error message.
 */
export function testCommand(cfg: Obj, repo: string, dir: string): TestCmd | string {
  const conf = (((cfg.repos ?? {}) as Obj)[repo] as Obj | undefined)?.test;
  const bad = (why: string) => `repos.${repo}.test: ${why}`;
  if (conf === undefined) {
    const { preset, script, wholeSuite } = detect(dir);
    if (wholeSuite) return { name: "custom", all: "npm test", ext: JS_EXT, what: "JS/TS" };
    return preset ? { name: preset, ...PRESETS[preset] }
      : `unsupported runner: '${script}' — set repos.${repo}.test in the workspace config (a preset: ${Object.keys(PRESETS).join(", ")}; or a command with {report})`;
  }
  if (typeof conf === "string") {
    if (PRESETS[conf]) return { name: conf, ...PRESETS[conf] };
    if (!conf.trim()) return bad("empty");
    return { name: "custom", all: conf, files: conf.includes("{files}") ? conf : undefined, ext: /./, what: "" };
  }
  if (typeof conf !== "object" || conf === null || Array.isArray(conf)) return bad("a preset, a command or a table");
  const t = conf as Obj, str = (k: string) => (typeof t[k] === "string" && t[k] ? String(t[k]) : undefined);
  const preset = str("preset");
  if (preset && !PRESETS[preset]) return bad(`unknown preset '${preset}' (${Object.keys(PRESETS).join(", ")})`);
  const base: Omit<TestCmd, "name" | "all"> = preset ? PRESETS[preset] : { ext: /./, what: "" };
  const all = str("all") ?? (preset ? PRESETS[preset].all : undefined);
  if (!all) return bad("'all' (the whole-suite command) or 'preset' is required");
  let ext = base.ext, what = base.what;
  if (str("ext")) {
    try { ext = new RegExp(str("ext")!); } catch (e) { return bad(`ext: ${(e as Error).message}`); }
    what = `matching ${str("ext")}`;
  }
  return { name: preset ?? "custom", all, files: str("files") ?? (str("all") ? undefined : base.files),
    related: str("related") ?? (str("all") ? undefined : base.related), ext, what };
}

function tokens(line: string): { v: string; quoted: boolean }[] {
  const out: { v: string; quoted: boolean }[] = [];
  for (const w of line.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)) {
    const quoted = w[3] === undefined, v = w[1] ?? w[2] ?? w[3];
    if (w.index! > 0 && !/\s/.test(line[w.index! - 1]) && out.length) { out[out.length - 1].v += v; out[out.length - 1].quoted ||= quoted; }
    else out.push({ v, quoted });
  }
  return out;
}

/** A command line split into words: whitespace separates, '...' and "..." group. */
export const words = (line: string): string[] => tokens(line).map((t) => t.v);

/** A template's argv: a bare word {files} becomes one argument per file; {files} in any other word, the files joined by spaces. */
export function expandCmd(template: string, files: string[], report: string): string[] {
  return tokens(template).flatMap(({ v, quoted }) => v === "{files}" && !quoted ? files
    : [v.split("{report}").join(report).split("{files}").join(files.join(" "))]);
}

/** A JS tool's own entry in <dir>/node_modules (jest, vitest…), if any. */
export function localBin(dir: string, tool: string): string | undefined {
  try {
    const pj = join(dir, "node_modules", tool, "package.json");
    const bin = JSON.parse(readFileSync(pj, "utf8")).bin;
    const rel = typeof bin === "string" ? bin : bin?.[tool];
    return rel && /\.[cm]?js$/.test(rel) && existsSync(join(dirname(pj), rel)) ? join(dirname(pj), rel) : undefined;
  } catch { return undefined; }
}

/** Memory cap for a test suite: $VERIFY_MEM_MAX, else machine.test_mem_max. */
export function testCap(cfg: Obj): { cap?: number; mode: MemMode } {
  const mach = (cfg.machine ?? {}) as Obj;
  return { cap: parseSize(process.env.VERIFY_MEM_MAX || String(mach.test_mem_max ?? "off")), mode: (mach.mem_enforce as MemMode | undefined) ?? "auto" };
}

/** Run argv in `dir` under the cap, without the conductor's identity (a suite may run orq itself); its output goes to the screen and log (unless !show). Resolves to the exit code. */
export function runTests(dir: string, argv: string[], cap: { cap?: number; mode: MemMode }, c: Ctx, timeoutMs: number, show = true): Promise<{ code: number; timedOut: boolean; output: string[] }> {
  const [tool, ...args] = argv, bin = localBin(dir, tool);
  const [cmd, rest] = tool === "node" ? [process.execPath, args] : bin ? [process.execPath, [bin, ...args]]
    : tool === "jest" || tool === "vitest" ? ["npx", argv] : [tool, args];
  const output: string[] = [];
  let timedOut = false;
  return runCapped(cmd, rest, {
    ...cap, timeoutMs, onTimeout: () => { timedOut = true; }, cwd: dir, env: workerEnv(process.env, c.parent), quote: true, stdio: show ? ["ignore", "pipe", "pipe"] : "ignore",
    onSpawn: (p) => {
      c.child = p.pid;
      if (show) for (const s of [p.stdout, p.stderr]) s?.setEncoding("utf8").on("data", (d: string) => { for (const l of d.replace(/\r?\n$/, "").split(/\r?\n/)) { output.push(l); if (output.length > 20) output.shift(); c.say(l); } });
    },
  }).then((code) => ({ code, timedOut, output })).finally(() => { c.child = undefined; });
}

/** Configured wall time per test command; invalid values warn and use the default. */
export function testTimeoutMin(cfg: Obj): number {
  const raw = ((cfg.machine ?? {}) as Obj).test_timeout_min ?? 20;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  console.error(`orq: invalid machine.test_timeout_min (${String(raw)}); using default 20 minutes`);
  return 20;
}

interface TestReport {
  failed: string[];
  loadErrors: string[];
  total: number;
  perFile: boolean;
  fileCounts: Record<string, number>;
}

/** Result of one run: exit code and any parsed report data. */
export interface SuiteRun extends Partial<TestReport> {
  code: number;
  reported: boolean;
  perFile: boolean;
  timedOut: boolean;
  output: string[];
}

/** The test command in `mode` (its template must exist) in `dir`, its report read into "<file> :: <test>" lines. */
export async function runSuite(dir: string, tc: TestCmd, mode: Mode, files: string[], cap: { cap?: number; mode: MemMode }, c: Ctx,
  timeoutMin = 20, show = true): Promise<SuiteRun> {
  const template = tc[mode]!, reported = template.includes("{report}");
  const report = join(tmpdir(), `orq-tests-${process.pid}-${Date.now()}.report`);
  try {
    const run = await runTests(dir, expandCmd(template, files, report), cap, c, timeoutMin * 60_000, show);
    if (run.timedOut) return { code: run.code, reported, perFile: false, timedOut: true, output: run.output };
    const r = reported ? failures(report, dir) : undefined;
    return { code: run.code, reported, perFile: false, timedOut: false, output: run.output, ...r };
  } finally { rmSync(report, { force: true }); }
}

/** A test file path from the report, relative to the repo folder (forward slashes, as on Linux). */
export function relTo(dir: string, file: string): string {
  const dirs = [dir];
  try { dirs.push(realpathSync(dir)); } catch { /* gone */ }
  for (const d of dirs) {
    const r = relative(d, file);
    if (r && !r.startsWith("..") && !isAbsolute(r)) return r.split("\\").join("/");
  }
  return file.split("\\").join("/");
}

/** Failed tests in a report — JUnit XML, or jest/vitest JSON — as sorted unique "<file> :: <test>" lines, plus the total. */
export function failures(report: string, dir: string): TestReport | undefined {
  let text: string;
  try { text = readFileSync(report, "utf8"); } catch { return undefined; }
  if (text.trimStart().startsWith("<")) return junitFailures(text, dir);
  let j: { numTotalTests?: number; testResults?: {
    name?: string; status?: string; failureMessage?: string; assertionResults?: { status: string; fullName: string }[];
  }[] };
  try { j = JSON.parse(text); } catch { return undefined; }
  const failed = new Set<string>(), loadErrors = new Set<string>();
  const fileCounts: Record<string, number> = {};
  let perFile = false;
  for (const f of j.testResults ?? []) {
    const file = f.name ? relTo(dir, isAbsolute(f.name) ? f.name : join(dir, f.name)) : undefined;
    const assertions = f.assertionResults ?? [];
    if (file) {
      perFile = true;
      fileCounts[file] = assertions.filter((a) => a.status === "passed" || a.status === "failed").length;
      if (!assertions.length && (f.status === "failed" || f.failureMessage)) {
        loadErrors.add(file);
        failed.add(file);
      }
    }
    for (const a of assertions) if (a.status === "failed") failed.add(file ? `${file} :: ${a.fullName}` : a.fullName);
  }
  return { failed: [...failed].sort(), loadErrors: [...loadErrors].sort(), total: j.numTotalTests ?? 0, perFile, fileCounts };
}

const unxml = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, e: string) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
    : ({ lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" } as Record<string, string>)[e.toLowerCase()]);

function attrs(s: string): Record<string, string> {
  const a: Record<string, string> = {};
  for (const x of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) a[x[1]] = unxml(x[2] ?? x[3]);
  return a;
}

/**
 * Failed test cases (a <failure> or <error> inside) of a JUnit XML report. The test's file: its own `file`, else the
 * nearest suite's; without one the line is the test name alone (no " :: "). Its name: the enclosing suites (describe
 * blocks; not the one named after the file) and its own; a single suite that differs from the classname (pytest's
 * "pytest", around "pkg.module.Class") gives way to the classname.
 */
export function junitFailures(xml: string, dir: string): TestReport {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  const suites: Record<string, string>[] = [], failed = new Set<string>(), loadErrors = new Set<string>();
  let total = 0, perFile = false, tc: { a: Record<string, string>; in: Record<string, string>[]; failed: boolean; skipped: boolean } | undefined;
  const fileCounts: Record<string, number> = {};
  const done = (t: NonNullable<typeof tc>) => {
    const raw = t.a.file || [...t.in].reverse().find((s) => s.file)?.file;
    const file = raw ? relTo(dir, isAbsolute(raw) ? raw : join(dir, raw)) : undefined;
    if (file) {
      perFile = true;
      if (!t.skipped) fileCounts[file] = (fileCounts[file] ?? 0) + 1;
    }
    if (!t.failed) return;
    if (file && t.a.classname === "test" && t.a.name
      && (t.a.name === raw || relTo(dir, isAbsolute(t.a.name) ? t.a.name : join(dir, t.a.name)) === file)) {
      loadErrors.add(file);
      failed.add(file);
      return;
    }
    let parts = t.in.map((s) => s.name ?? "").filter((n) => n && n !== file && !(raw && n === raw) && !t.in.some((s) => s.file === n));
    const cls = t.a.classname ?? "";
    if (parts.length === 1 && cls && cls !== parts[0]) parts = [cls];
    const name = [...parts, t.a.name ?? "?"].join(" ");
    failed.add(file ? `${file} :: ${name}` : name);
  };
  for (const x of text.matchAll(/<(\/?)(testsuite|testcase|failure|error|skipped)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
    const [, close, tag, rawAttrs, self] = x;
    if (tag === "testsuite") { if (close) suites.pop(); else if (!self) suites.push(attrs(rawAttrs)); }
    else if (tag === "testcase") {
      if (close) { if (tc) done(tc); tc = undefined; continue; }
      total++;
      const t = { a: attrs(rawAttrs), in: [...suites], failed: false, skipped: false };
      if (self) done(t); else tc = t;
    } else if (!close && tc) {
      if (tag === "skipped") tc.skipped = true;
      else tc.failed = true;
    }
  }
  return { failed: [...failed].sort(), loadErrors: [...loadErrors].sort(), total, perFile, fileCounts };
}

/** node_modules of the main clone into a temporary worktree (a junction on Windows: no admin rights needed). */
export function linkModules(from: string, to: string): void {
  try { symlinkSync(realpathSync(join(from, "node_modules")), join(to, "node_modules"), process.platform === "win32" ? "junction" : "dir"); }
  catch { /* none */ }
}

/**
 * Remove a temporary worktree. The node_modules link goes first, by itself: git on Windows can't remove a junction
 * (and must never walk into the main clone's node_modules through it).
 */
export function dropWorktree(repo: string, dir: string): void {
  stopWorktreeProcesses(dir);
  const nm = join(dir, "node_modules");
  try { if (lstatSync(nm).isSymbolicLink() || process.platform === "win32") unlinkSync(nm); } catch { try { rmdirSync(nm); } catch { /* none */ } }
  if (git(repo, "worktree", "remove", "--force", dir) === undefined && existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    git(repo, "worktree", "prune");
  }
}

/** "2026-10-27" in local time (date -I). */
export const today = () => {
  const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** A line to both the screen and the run's log. */
export const teller = (log: WriteStream) => (l: string) => { process.stdout.write(`${l}\n`); log.write(`${l}\n`); };

// --- the background job: launched on the TerminalHost like orq agent; .pid while running, .done at the end ----------
export interface TestJob {
  cmd: "verify" | "baseline"; title: string; ws: string; repo: string; wt: string; base: string; out: string;
  redGreen?: boolean;
  parent: string; host: Host; closeAfter: number; keep: boolean;
  // owner/token (src/inbox.ts): undefined for an `-x`/`--here` run, which never goes through launchJob and
  // prints its result directly to the caller — no inbox event for it.
  owner?: string; token?: string;
  progress?: ProgressPolicy; // policy.progress, read once at launch (src/progress.ts); `orq verify` only — a
  // baseline's single full-suite run has no intermediate evidence to watch.
}

const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

/** Write <out>.job.json and start `orq <cmd> --run <job>` on the host (herdr tab, tmux window or background), in the
 *  worktree (verify) or the main clone (baseline). `j.repo` is a name, so its folder is resolved under the workspace.
 *  `stale`: an earlier run's files, removed once the dispatch is allowed; `onStart` runs right before the launch.
 *  Undefined: the issue belongs to another conductor (said on stderr) and nothing was touched or started. */
export async function launchJob(cfg: Obj, j: Omit<TestJob, "parent" | "host" | "closeAfter" | "keep" | "owner" | "token">, group: string,
  stale: string[], onStart: () => void = () => {}): Promise<string | undefined> {
  const mach = (cfg.machine ?? {}) as Obj;
  const closeAfter = Number(process.env.HERDR_CLOSE_DELAY ?? mach.close_tab_after ?? 20);
  const job: TestJob = { ...j, parent: process.env.HERDR_PANE_ID ?? "", host: detectHost(cfg), closeAfter,
    keep: process.env.HERDR_KEEP_TAB === "1" || process.env.ORQ_KEEP_TAB === "1" || closeAfter <= 0,
    owner: conductorIdentity().me, token: randomUUID(), progress: progressPolicy(cfg) };
  const started = await dispatchAsOwner(j.out, job.owner ?? "", () => {
    for (const f of stale) rmSync(f, { force: true });
    writeAtomic(`${j.out}.job.json`, JSON.stringify(job, null, 1));
  });
  if (!started) return undefined;
  onStart();
  return launch(job.host, { group, title: j.title, dir: j.cmd === "verify" ? j.wt : join(j.ws, j.repo), keep: job.keep,
    argv: [process.execPath, CLI, j.cmd, "--run", `${j.out}.job.json`], id: `${j.cmd}-${Math.floor(Date.now() / 1000)}-${process.pid}` });
}

export interface Ctx { say: (l: string) => void; slots: number; parent?: string; child?: number; cleanup: (() => void)[] }

/**
 * Run `body` as the job's runner: holds a slot in the "verify" queue (label shown by orq board), writes <out>.pid
 * meanwhile and <out>.done after (`done(status)` gives its fields), notifies the conductor's herdr pane, closes its
 * own tab. A signal (tab closed, Ctrl+C) still frees the slot, removes temporary worktrees and writes .done.
 */
export async function inJob(j: TestJob, label: string, slots: number, body: (c: Ctx) => Promise<boolean>,
  done: (st: string) => { fields: string; notice: string }): Promise<number> {
  const O = j.out;
  writeFileSync(`${O}.pid`, String(process.pid));
  const log = createWriteStream(`${O}.log`), sayRaw = teller(log);
  // A test command's own output is the only evidence this job has; labelled activity when it parses, else a
  // generic fallback (testProgress, src/progress.ts, reads the same fallback from a run's .log).
  let lastActivityAt: number | undefined, lastActivity = "test output", progressSeq = 0;
  const say = (l: string) => { lastActivityAt = Date.now(); lastActivity = logActivity(l) ?? lastActivity; sayRaw(l); };
  const c: Ctx = { say, slots, parent: j.parent, cleanup: [] };
  let st = "fail", ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    for (const f of c.cleanup.splice(0)) try { f(); } catch { /* best effort */ }
    release("verify", process.pid);
    const { fields, notice } = done(st);
    const doneText = `${fields} at=${new Date().toISOString()}\n`;
    const answer = answerPath(O), line = formatDoneLine(j.title, doneText, answer);
    const inboxId = persistDone({ prefix: O, owner: j.owner, token: j.token, title: j.title }, st, line, isLoud(line), answer);
    writeDone(O, doneText);
    rmSync(`${O}.pid`, { force: true });
    if (j.parent) notify(j.parent, `[HERDR-AGENT DONE] ${notice}`, undefined, inboxId);
    say(`[${j.cmd} ${"finished"}: ${fields}] ${notice.replace(/.* answer: /, "")}`);
  };
  const stop = () => { if (c.child) killTree(c.child); finish(); process.exit(130); };
  const sigs: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of sigs) process.on(s, stop);
  try {
    await acquire("verify", process.pid, label, slots, () => say("another verification is running; waiting for my turn..."));
    // Time in the queue doesn't count: the quiet/every clock starts now, once the turn is actually active.
    lastActivityAt = Date.now();
    if (j.cmd === "verify" && j.progress && (j.progress.quietMin > 0 || j.progress.everyMin > 0)) {
      const pol = j.progress, watch: ProgressWatchState = {}, turnStartedAt = Date.now();
      // 50ms floor (not 1s): a fractional quiet_min in a test must still see several ticks inside a couple of
      // real seconds.
      const tickMs = Math.max(0.05, Number(process.env.ORQ_PROGRESS_TICK_S ?? 30)) * 1000;
      const timer = setInterval(() => {
        try {
          const now = Date.now();
          const sig = progressStep(watch, now, { state: "running", activity: lastActivity, activityAt: lastActivityAt, turnStartedAt }, pol);
          if (!sig) return;
          const line = `[ORQ AGENT WARN] ${formatProgressWarn(j.title, sig)}`;
          const inboxId = persistProgress({ prefix: O, owner: j.owner, token: j.token, title: j.title }, line, progressSeq++);
          // Another process racing this timer (there is none in-process here, but `finish()` itself can run
          // concurrently with a queued tick) may have already ended the turn: don't leave a stale notice pending.
          if (existsSync(`${O}.done`)) { supersedeProgress(O); return; }
          if (j.parent) notify(j.parent, line, undefined, inboxId);
        } catch { /* a failed reading never affects the run */ }
      }, tickMs);
      timer.unref();
      c.cleanup.push(() => clearInterval(timer));
    }
    if (await body(c)) st = "ok";
  } catch (e) {
    say(`orq ${j.cmd}: ${(e as Error).message}`);
  } finally {
    finish();
    for (const s of sigs) process.off(s, stop);
  }
  await new Promise((r) => log.end(r));
  if (j.host !== "plain" && !j.keep) { await new Promise((r) => setTimeout(r, j.closeAfter * 1000)); closeOwnTab(j.host); }
  return st === "ok" ? 0 : 1;
}

/** Tell the conductor's herdr pane (src/notice.ts): returns at once, delivery runs detached with retries and a log. */
export { handoffFile, notify };
