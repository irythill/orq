/**
 * Agent scoreboard built from the .orquestra/ run history.
 * "new" tokens exclude cache reads (what budgets/quota use); "tot" includes them. Implementation
 * delivery means the issue's first review of the same repo said APPROVED. A fix round (-R) reuses
 * the implementation prefix, so the "impl" row reflects only the last round under that prefix.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "./spawn.js";
import { agentDisplayName, argvModel, tokenize } from "./agents.js";
import { DEFAULTS, type Obj } from "./config.js";
import { doneStatus } from "./process.js";
import { stoppedOnRequest } from "./stop-request.js";
import { collectRounds, designReviewRecords, fronts, HEAVY, hasVerdict, parseFindings, readInvalid, readSeverity, similar,
  summarizeDesignReviews, type DesignMetrics, type DesignReview, type Metrics } from "./rounds.js";
import { claudeTranscript } from "./run-guard.js";

export interface Run {
  issue: string; name: string; agent: string; model: string; role: string; ok: boolean;
  secs: number; timed: boolean; new: number; tot: number; repo: string; approved?: boolean; at: number /* .done mtime, ms */;
  start: number; // <prefix>.run.sh mtime, ms; orq gc's archive summary cutoff is applied against this
  split?: TokenSplit;
  loop?: boolean; halluc?: boolean; // undefined = nothing to judge it by
  rounds?: number; // the round count of the front this run belongs to (src/rounds.ts fronts()), when one is on disk
  design?: DesignReview;
}
export interface Row {
  role: string; agent: string; display?: string; model: string; n: number; ok: number; approved: number | null; n_appr: number;
  min: number | null; new: number | null; tot: number | null; wtok: number | null;
  loop?: number | null; n_loop?: number; halluc?: number | null; n_halluc?: number; // % of the runs that could be judged
  rounds?: number | null; // median of the runs' front round count (absent/null: no front data on disk)
  design?: DesignMetrics;
}

export interface TokenSplit {
  input: number; cache_write: number; cache_read: number; output: number; reasoning: number;
}

const ROLE = /^(impl|fix\d*|review\d*|[a-z]+-review\d*|watchdog\d*)-?/;
const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };

export interface SecondReviewerGroup { level: string; bucket: "<400" | "400–999" | "≥1000" | "?"; pairs: number; onlySecondCatches: number; rate: number }
export interface SecondReviewerStats { pairs: number; onlySecondCatches: number; rate: number; groups: SecondReviewerGroup[] }

const BINS = /^(codex|claude|opencode|agy|copilot)$/;

/** The model a log says was used: Claude's init event, Codex's banner, opencode's step events. */
function logModel(log: string): string | undefined {
  return /"type"\s*:\s*"system"[^\n]*?"model"\s*:\s*"([^"]+)"/.exec(log)?.[1] ?? /^model: (\S+)/m.exec(log)?.[1]
    ?? /"modelID"\s*:\s*"([^"]+)"/.exec(log)?.[1];
}

/** The argv of a generated .run.sh: its command, shell-tokenized (quotes span lines), without leading VAR=value words. */
function runArgv(run: string): string[] {
  const body = run.split("\n").filter((l) => !l.startsWith("#") && !l.startsWith("cd ")).join("\n");
  const words = tokenize(body.replace(/\s<\s\S+\s*$/, "")).map((w) => w.text);
  while (words.length && /^\w+=/.test(words[0])) words.shift();
  return words;
}

/** [agent, model] of a run. `job` is <prefix>.job.json (argv + agent), `pick` the `-a … -m …` line it was dispatched with
 *  (used only when it names the same agent). */
export function agentModel(run: string, log: string, job?: { agent?: string; argv?: string[]; env?: Record<string, string> }, pick = ""): [string, string] {
  let argv = job?.argv ?? runArgv(run);
  const base = (w: string) => w.split(/[\\/]/).pop()!;
  // Older runs wrap the agent (systemd-run …, git worktree … && codex): start at the first agent CLI found.
  const at = job ? 0 : argv.findIndex((w) => BINS.test(base(w)));
  if (at > 0) argv = argv.slice(at);
  const bin = base(argv[0] ?? "");
  let agent = job?.agent || bin || "?";
  if (agent === "agy") agent = "antigravity";
  const picked = / -a (\S+)/.exec(` ${pick}`)?.[1] === agent ? / -m (\S+)/.exec(pick)?.[1] : undefined;
  // opencode's screen takes the model in its config env, not -m.
  const envModel = /"model":"([^"]+)"/.exec(job?.env?.OPENCODE_CONFIG_CONTENT ?? "")?.[1];
  const model = argvModel(argv) ?? envModel ?? picked ?? logModel(log);
  if (model) return [agent, model.split("/").pop()!];
  return [agent, /^(codex|claude|opencode|agy)$/.test(bin) ? "default" : "-"];
}

function codexSession(sid: string): string | undefined {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  const ls = (d: string) => { try { return readdirSync(d); } catch { return []; } };
  for (const y of ls(root)) for (const mo of ls(join(root, y))) for (const d of ls(join(root, y, mo))) {
    const f = ls(join(root, y, mo, d)).find((x) => x.startsWith("rollout-") && x.endsWith(`-${sid}.jsonl`));
    if (f) return join(root, y, mo, d, f);
  }
}

type TokenCounts = [number, number, TokenSplit?];
const numeric = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : 0;
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const split = (input: unknown, cacheWrite: unknown, cacheRead: unknown, output: unknown, reasoning: unknown = 0): TokenSplit =>
  ({ input: numeric(input), cache_write: numeric(cacheWrite), cache_read: numeric(cacheRead), output: numeric(output), reasoning: numeric(reasoning) });
const addSplit = (a: TokenSplit, b: TokenSplit): void => {
  a.input += b.input; a.cache_write += b.cache_write; a.cache_read += b.cache_read; a.output += b.output; a.reasoning += b.reasoning;
};

/** Weighted token count from reported usage: per weight, the agent's override, else the policy's, else the built-in;
 *  a value that isn't a finite number is skipped. */
export function weightedTokens(usage: TokenSplit, cfg: Obj = DEFAULTS, agent = ""): number {
  const defaults = (DEFAULTS.policy as Obj).token_weights as Obj;
  const policy = ((cfg.policy as Obj | undefined)?.token_weights as Obj | undefined) ?? {};
  const agentWeights = ((((cfg.agents as Obj | undefined)?.[agent]) as Obj | undefined)?.token_weights as Obj | undefined) ?? {};
  const w = (k: string) => numeric([agentWeights[k], policy[k], defaults[k]].find((v) => typeof v === "number" && Number.isFinite(v)));
  return usage.input * w("in") + usage.cache_write * w("cache_write")
    + usage.cache_read * w("cache_read") + (usage.output + usage.reasoning) * w("out");
}

/** [new, total, split?] — new excludes cache reads; split is present only when the agent reports token categories. */
export function tokens(agent: string, log: string, sid = ""): TokenCounts {
  let neu = 0, tot = 0;
  if (agent === "codex") {
    const f = sid && codexSession(sid);
    if (f) {
      const last = read(f).split("\n").filter((l) => l.includes('"total_token_usage"')).pop();
      const u = last && /"total_token_usage"\s*:\s*(\{[^}]*\})/.exec(last);
      if (u) {
        const j = JSON.parse(u[1]);
        const input = numeric(j.input_tokens), cacheRead = numeric(j.cached_input_tokens), cacheWrite = numeric(j.cache_write_input_tokens);
        const hasSplit = has(j, "input_tokens") && has(j, "output_tokens");
        const usage = hasSplit ? split(Math.max(0, input - cacheRead - cacheWrite), cacheWrite, cacheRead,
          Math.max(0, numeric(j.output_tokens) - numeric(j.reasoning_output_tokens)), j.reasoning_output_tokens) : undefined;
        const counts: TokenCounts = [numeric(j.total_tokens) - cacheRead, numeric(j.total_tokens)];
        if (usage) counts.push(usage);
        return counts;
      }
    }
    const all = [...log.matchAll(/tokens used\s*\n\s*([\d,]+)/g)];
    if (all.length) tot = neu = Number(all[all.length - 1][1].replace(/,/g, ""));
    return [neu, tot];
  }
  let usageSplit: TokenSplit | undefined, splitKnown = true;
  for (const line of log.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (agent === "claude" && e.type === "result") {
      const u = e.usage ?? {};
      const n = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
      [neu, tot] = [n, n + (u.cache_read_input_tokens ?? 0)];
      usageSplit = has(u, "input_tokens") || has(u, "cache_creation_input_tokens") || has(u, "cache_read_input_tokens") || has(u, "output_tokens")
        ? split(u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens) : undefined;
    } else if (agent === "opencode" && e.type === "step_finish") {
      const t = e.part?.tokens ?? {};
      // Newer opencode has no total: input + output + reasoning + cache.
      const all = t.total ?? (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
      neu += all - (t.cache?.read ?? 0);
      tot += all;
      const hasSplit = ["input", "output", "reasoning"].some((k) => has(t, k)) || (t.cache && typeof t.cache === "object");
      if (hasSplit) {
        usageSplit ??= split(0, 0, 0, 0);
        addSplit(usageSplit, split(t.input, t.cache?.write, t.cache?.read, t.output, t.reasoning));
      } else if (t.total !== undefined) splitKnown = false;
    } else if (agent === "antigravity" && e.event === "result") {
      const u = e.result?.usage ?? {};
      [neu, tot] = [u.total_tokens ?? 0, (u.total_tokens ?? 0) + (u.cache_read_tokens ?? 0)]; // agy's total excludes cache
      if (has(u, "input_tokens") && has(u, "output_tokens"))
        usageSplit = split(u.input_tokens, u.cache_write_input_tokens ?? u.cache_creation_input_tokens,
          u.cache_read_tokens ?? u.cache_read_input_tokens, u.output_tokens);
    }
  }
  const counts: TokenCounts = [neu, tot];
  if (splitKnown && usageSplit) counts.push(usageSplit);
  return counts;
}

/** [new, total] of the Claude messages in a transcript stamped within [from, to] (ms). The transcript repeats a message
 *  per content block with the same usage: each message id counts once. */
export function transcriptTokens(text: string, from: number, to: number): TokenCounts {
  const seen = new Set<string>();
  let neu = 0, tot = 0;
  const usageSplit = split(0, 0, 0, 0);
  let hasUsage = false;
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const u = e.type === "assistant" ? e.message?.usage : undefined, t = Date.parse(e.timestamp ?? "");
    if (!u || !(t >= from && t <= to)) continue;
    const id = e.message.id ?? e.uuid;
    if (id) { if (seen.has(id)) continue; seen.add(id); }
    const n = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    neu += n; tot += n + (u.cache_read_input_tokens ?? 0);
    addSplit(usageSplit, split(u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens));
    hasUsage ||= has(u, "input_tokens") || has(u, "cache_creation_input_tokens") || has(u, "cache_read_input_tokens") || has(u, "output_tokens");
  }
  const counts: TokenCounts = [neu, tot];
  if (hasUsage) counts.push(usageSplit);
  return counts;
}

/** The transcript files of a Claude session: the session's own and its subagents'. */
function claudeFiles(cdir: string, sid: string): string[] {
  const f = claudeTranscript(cdir, sid);
  if (!f) return [];
  const sub = join(dirname(f), sid, "subagents");
  let extra: string[] = [];
  try { extra = readdirSync(sub).filter((x) => x.endsWith(".jsonl")).map((x) => join(sub, x)); } catch { /* none */ }
  return [f, ...extra];
}

/** Does an answer say the tests pass? (A child is told not to run them, so the claim is either false or unchecked.) */
export function claimsPass(text: string): boolean {
  return text.split("\n").some((l) => /\b(?:tests?|specs?|test suite|jest|vitest|testes?)\b[^.\n]{0,40}?\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|passam|passaram|passando|verdes?)\b/i.test(l)
    && !/\b(?:not|never|didn'?t|did not|don'?t|no|without|n[ãa]o|sem|nenhum)\b[^.\n]{0,20}?\b(?:run|ran|rodei|rodar|executei|executar|rodad)/i.test(l));
}

/** Repo-relative file paths an answer names ("src/a.ts", "`lib/x.py:12`"); orq's own files and dependencies are left out. */
export function refPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s`'"(\[])((?:[\w@.-]+\/)+[\w@-][\w@.-]*\.[A-Za-z]\w{0,5})(?=[\s`'"),\]:;]|\.(?:\s|$)|$)/gm)) {
    const p = m[1].replace(/^\.\//, "");
    if (/(?:^|\/)(?:\.orquestra|\.worktrees|node_modules|\.git)\//.test(p) || p.startsWith("../")) continue;
    out.add(p);
  }
  return [...out];
}

const gitOut = (dir: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : undefined;
};

/** The paths in `text` that exist neither in the worktree nor in HEAD's or `start`'s tree (a file the run deleted counts
 *  as existing). A path also matches a tracked file it is the tail of ("Foo.tsx" said from inside a package). */
export function missingRefs(dir: string, text: string, start?: string): { head?: string; checked: number; missing: string[] } {
  const paths = refPaths(text), head = gitOut(dir, "rev-parse", "HEAD")?.trim();
  if (!paths.length || !head) return { head, checked: 0, missing: [] };
  const tracked = new Set<string>();
  for (const rev of [head, start]) if (rev) for (const f of (gitOut(dir, "ls-tree", "-r", "--name-only", rev) ?? "").split("\n")) if (f) tracked.add(f);
  const known = (p: string) => existsSync(join(dir, p)) || tracked.has(p) || [...tracked].some((f) => f.endsWith(`/${p}`));
  const missing = paths.filter((p) => !known(p));
  return { head, checked: paths.length, missing };
}

/** <prefix>.refs: "head=<sha> checked=<n> missing=<a,b>" (missing may be empty). */
export const refsLine = (r: ReturnType<typeof missingRefs>) => `head=${r.head ?? ""} checked=${r.checked} missing=${r.missing.join(",")}\n`;
function parseRefs(text: string): { head: string; missing: number } | undefined {
  const r = /head=(\S*) checked=\d+ missing=(\S*)/.exec(text);
  return r ? { head: r[1], missing: r[2] ? r[2].split(",").length : 0 } : undefined;
}

const LOOPING = new Set(["over_max", "at_max", "same_finding", "repeated"]);

/** The runs of one `.orquestra/<issue>/` folder, as `collectRuns` builds them (no `approved`/`loop`/`halluc` yet:
 *  those need the full batch, set by `setApproved`/`judge`). A run ended by `orq agent stop` is left out. `cutoff` skips runs started before it (ms epoch; -Infinity for none). */
export function collectIssueRuns(ws: string, issue: string, cutoff: number): Run[] {
  const base = join(ws, ".orquestra"), runs: Run[] = [];
  let files: string[];
  try { files = readdirSync(join(base, issue)); } catch { return runs; }
  for (const f of files.filter((x) => x.endsWith(".run.sh"))) {
    const pre = join(base, issue, f.slice(0, -".run.sh".length));
    const runF = `${pre}.run.sh`, done = `${pre}.done`;
    const rs = statSync(runF);
    if (rs.mtimeMs < cutoff || !existsSync(done)) continue;
    const txt = read(runF);
    if (txt.includes("herdr-verify") || txt.includes("herdr-baseline")) continue;
    const log = read(`${pre}.log`);
    let job: { agent?: string; argv?: string[]; env?: Record<string, string>; session?: string } | undefined;
    try { job = JSON.parse(read(`${pre}.job.json`)); } catch { /* older run */ }
    const [agent, model] = agentModel(txt, log, job, read(`${pre}.pick`));
    const dt = read(done);
    if (stoppedOnRequest(dt)) continue; // says nothing about the agent: neither a failure nor a success
    const start = rs.mtimeMs, doneAt = statSync(done).mtimeMs;
    const first = read(`${pre}.turns`).split("\n").map((l) => Date.parse(l)).find((t) => t >= start) ?? NaN;
    const end = Number.isFinite(first) ? first : doneAt;
    const timed = Number.isFinite(first) || (!/\bmode=tui\b/.test(dt) && doneStatus(dt) !== "killed");
    const name = basename(pre);
    const rm = ROLE.exec(name);
    const role = rm && rm[1].includes("review") ? "review"
      : rm && rm[1].startsWith("watchdog") ? "watchdog"
      : name.startsWith("fix") || txt.includes("-R ") || txt.includes(" resume ") || txt.includes("--resume") ? "fix"
        : name.startsWith("impl") ? "impl" : "other";
    const out = read(`${pre}.out.md`);
    const sid = read(`${pre}.id`).trim() || job?.session || "";
    let [neu, tot, runSplit] = tokens(agent, log, sid);
    if (agent === "claude" && !tot && sid) {
      const cdir = job?.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
      const transcriptSplit = split(0, 0, 0, 0);
      let sawTranscriptTokens = false, allTranscriptSplits = true;
      for (const f of claudeFiles(cdir, sid)) {
        const [a, b, s] = transcriptTokens(read(f), start, doneAt);
        neu += a; tot += b;
        if (b) {
          sawTranscriptTokens = true;
          if (s) addSplit(transcriptSplit, s); else allTranscriptSplits = false;
        }
      }
      runSplit = sawTranscriptTokens && allTranscriptSplits ? transcriptSplit : undefined;
    }
    const repo = name.replace(/^(?:impl|fix\d*|review\d*|[a-z]+-review\d*|watchdog\d*)-/, "");
    runs.push({ issue, name, agent, model, role, ok: doneStatus(dt) === "ok" && out.trim() !== "",
      secs: Math.max(0, Math.floor((end - start) / 1000)), timed, new: neu, tot, at: doneAt, start,
      repo, split: runSplit });
  }
  return runs;
}

/** Sets `approved` on the impl/fix runs of a repo whose review said so; needs `${issue}/review-${repo}.out.md` on disk. */
export function setApproved(ws: string, runs: Run[]): void {
  const base = join(ws, ".orquestra");
  for (const r of runs.filter((x) => x.role === "impl")) {
    const rv = join(base, r.issue, `review-${r.repo}.out.md`);
    if (!existsSync(rv)) continue;
    // Older runs wrote the verdict in Portuguese (APROVADO).
    const t = read(rv).slice(0, 4000).toUpperCase();
    r.approved = (t.includes("APPROVED") || t.includes("APROVADO")) &&
      !["NOT APPROVED", "REPROVADO", "NÃO APROVADO"].some((x) => t.includes(x));
  }
}

export function collectRuns(ws: string, days: number, maxRounds = 2): Run[] {
  const cutoff = Date.now() - days * 86400_000;
  const base = join(ws, ".orquestra");
  const dirs = (() => { try { return readdirSync(base).filter((d) => !d.startsWith(".")); } catch { return []; } })();
  const runs: Run[] = dirs.flatMap((issue) => collectIssueRuns(ws, issue, cutoff));
  attachDesignRecords(ws, runs);
  setApproved(ws, runs);
  judge(ws, runs, maxRounds);
  const live = new Set(dirs.map((d) => d.toLowerCase()));
  for (const issue of archivedIssues(ws)) {
    if (live.has(issue.toLowerCase())) continue; // a dir and an archive for the same issue: the dir wins
    const summary = readArchiveSummary(ws, issue);
    if (summary) runs.push(...summary.runs.filter((r) => r.start >= cutoff));
  }
  return runs;
}

/** Adds saved design outcomes to review runs before grouping or archiving them. */
function attachDesignRecords(ws: string, runs: Run[]): void {
  const issues = new Set(runs.filter((r) => r.role === "review").map((r) => r.issue));
  for (const issue of issues) {
    let records: ReturnType<typeof designReviewRecords>;
    try { records = designReviewRecords(join(ws, ".orquestra", issue)); } catch { continue; }
    const byName = new Map(records.filter((r) => r.enabled).map((r) => [r.review, r]));
    for (const run of runs.filter((r) => r.issue === issue && r.role === "review")) {
      const record = byName.get(run.name);
      if (record) run.design = record;
    }
  }
}

/** Sets loop/halluc on the runs that can be judged. Looping (implementer, per issue): the issue's
 *  rounds (src/rounds.ts) hit max_rounds or repeated a heavy finding, or needed a watchdog diagnosis.
 *  Hallucination: an implementer whose answer claims passing tests while `orq verify` of the same
 *  commit has new failures, or names repo files that don't exist; a reviewer with a finding the
 *  conductor marked invalid. */
function judge(ws: string, runs: Run[], maxRounds: number): void {
  const base = join(ws, ".orquestra");
  const metricsCache = new Map<string, Metrics | undefined>(), loops = new Map<string, boolean | undefined>();
  const invalid = new Map<string, Map<string, Set<number>>>();
  const metricsOf = (issue: string) => {
    if (!metricsCache.has(issue)) metricsCache.set(issue, collectRounds(ws, issue, maxRounds));
    return metricsCache.get(issue);
  };
  const loopOf = (issue: string) => {
    if (!loops.has(issue)) {
      const x = metricsOf(issue);
      let diag = false;
      try { diag = readdirSync(join(base, issue)).some((n) => /^diagnosis-\d+\.md$/.test(n)); } catch { /* gone */ }
      loops.set(issue, x ? diag || x.reasons.some((r) => LOOPING.has(r.code)) : undefined);
    }
    return loops.get(issue);
  };
  for (const r of runs) {
    const dir = join(base, r.issue), pre = join(dir, r.name);
    r.rounds = metricsOf(r.issue)?.fronts?.find((f) => f.name === r.repo)?.rounds;
    if (r.name.startsWith("impl-") && (r.role === "impl" || r.role === "fix")) {
      r.loop = loopOf(r.issue);
      const refs = parseRefs(read(`${pre}.refs`)), vdone = read(join(dir, `verify-${r.repo}.done`));
      let falsePass: boolean | undefined;
      if (vdone) {
        const failed = /\bstatus=fail\b/.test(vdone) && (/\bsplit=none\b/.test(vdone) || Number(/\bnew=(\d+)/.exec(vdone)?.[1] ?? 0) > 0);
        const vhead = /^# verify \S+ (\S+)/.exec(read(join(dir, `verify-${r.repo}.txt`)))?.[1] ?? "";
        // The same commit when both are known (either may be abbreviated); else the verify that ran after this answer.
        const same = refs?.head && vhead && vhead !== "?" ? refs.head.startsWith(vhead) || vhead.startsWith(refs.head)
          : statSync(join(dir, `verify-${r.repo}.done`)).mtimeMs >= statSync(`${pre}.done`).mtimeMs;
        if (same) falsePass = failed && claimsPass(read(`${pre}.out.md`));
      }
      if (refs || falsePass !== undefined) r.halluc = Boolean(falsePass) || (refs?.missing ?? 0) > 0;
    } else if (r.role === "review") {
      const n = parseFindings(read(`${pre}.out.md`), 0).length;
      if (!n) continue; // nothing claimed, nothing to be wrong about
      if (!invalid.has(r.issue)) invalid.set(r.issue, readInvalid(dir));
      r.halluc = (invalid.get(r.issue)!.get(r.name)?.size ?? 0) > 0;
    }
  }
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

/** Groups run history into per-agent medians, including weighted usage only from runs with a reported split. */
export function rows(runs: Run[], cfg: Obj = DEFAULTS): Row[] {
  const groups = new Map<string, Run[]>();
  for (const r of runs) {
    const k = JSON.stringify([r.role, r.agent, r.model]);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.keys()].sort().map((k) => {
    const rs = groups.get(k)!, [role, agent, model] = JSON.parse(k) as string[];
    const withTok = rs.filter((r) => r.tot), appr = rs.filter((r) => r.approved !== undefined).map((r) => r.approved!);
    const pct = (xs: boolean[]) => (xs.length ? Math.round(100 * xs.filter(Boolean).length / xs.length) : null);
    const lp = rs.filter((r) => r.loop !== undefined).map((r) => r.loop!), hl = rs.filter((r) => r.halluc !== undefined).map((r) => r.halluc!);
    const rnd = rs.filter((r) => r.rounds !== undefined).map((r) => r.rounds!);
    const designRows = rs.filter((r) => r.role === "review" && r.design).map((r) => ({ ...r.design!, agent, model }));
    const design = summarizeDesignReviews(designRows)[0];
    const display = agentDisplayName(cfg, agent);
    return { role, agent, ...(display !== agent ? { display } : {}), model, n: rs.length, ok: Math.round(100 * rs.filter((r) => r.ok).length / rs.length),
      approved: appr.length ? Math.round(100 * appr.filter(Boolean).length / appr.length) : null, n_appr: appr.length,
      min: rs.some((r) => r.timed) ? Math.round(median(rs.filter((r) => r.timed).map((r) => r.secs)) / 6) / 10 : null,
      new: withTok.length ? Math.floor(median(withTok.map((r) => r.new))) : null,
      tot: withTok.length ? Math.floor(median(withTok.map((r) => r.tot))) : null,
      rounds: rnd.length ? Math.round(median(rnd) * 10) / 10 : null,
      wtok: rs.some((r) => r.split) ? Math.floor(median(rs.filter((r) => r.split).map((r) => weightedTokens(r.split!, cfg, r.agent)))) : null,
      loop: pct(lp), n_loop: lp.length, halluc: pct(hl), n_halluc: hl.length, ...(design ? { design } : {}) };
  });
}

export const scoreboard = (ws: string, days: number, maxRounds = 2) => rows(collectRuns(ws, days, maxRounds));

function changedLines(diff: string): number {
  return diff.split(/\r?\n/).reduce((n, line) => n + ((line.startsWith("+") && !line.startsWith("+++"))
    || (line.startsWith("-") && !line.startsWith("---")) ? 1 : 0), 0);
}

function diffBucket(dir: string, first: string, second: string): SecondReviewerGroup["bucket"] {
  const path = existsSync(join(dir, `${first}.diff`)) ? join(dir, `${first}.diff`)
    : existsSync(join(dir, `${second}.diff`)) ? join(dir, `${second}.diff`) : undefined;
  if (!path) return "?";
  const lines = changedLines(read(path));
  return lines < 400 ? "<400" : lines < 1000 ? "400–999" : "≥1000";
}

function reviewLevel(dir: string, prefix: string): string {
  const direct = read(join(dir, `${prefix}.pick`));
  const pick = direct || read(join(dir, `${prefix.replace(/-\d+$/, "")}.pick`));
  const argv = /(?:^|\s)--level\s+(\S+)/.exec(pick)?.[1];
  return argv ?? "?";
}

export interface ReviewPair { level: string; bucket: SecondReviewerGroup["bucket"]; catches: boolean; first: string; second: string }

/** review/review2 pairs among `runs` with both verdicts on disk (`${issue}/<name>.out.md`): level, diff-size bucket and
 *  whether the second reviewer caught a heavy finding the first missed. Archived issues have neither file any more, so
 *  they yield nothing here; `orq gc` freezes this same computation into the archive summary before removing the folder. */
export function reviewPairs(ws: string, runs: Run[]): ReviewPair[] {
  const byRun = new Map(runs.map((r) => [`${r.issue}\0${r.name}`, r])), out: ReviewPair[] = [];
  for (const first of runs.filter((r) => r.role === "review" && r.name.startsWith("review-"))) {
    const secondName = `review2-${first.name.slice("review-".length)}`;
    const second = byRun.get(`${first.issue}\0${secondName}`);
    if (!second) continue;
    const dir = join(ws, ".orquestra", first.issue);
    const firstText = read(join(dir, `${first.name}.out.md`)), secondText = read(join(dir, `${second.name}.out.md`));
    if (!hasVerdict(firstText) || !hasVerdict(secondText)) continue;
    const invalid = readInvalid(dir), severity = readSeverity(dir);
    const validFindings = (name: string, output: string) => parseFindings(output, 0).flatMap((finding, i) => {
      const number = i + 1;
      if (invalid.get(name)?.has(number)) return [];
      finding.severity = severity.get(name)?.get(number) ?? finding.severity;
      return [finding];
    });
    const firstFindings = validFindings(first.name, firstText);
    const secondFindings = validFindings(second.name, secondText);
    const catches = secondFindings.some((f) => HEAVY.has(f.severity) && !firstFindings.some((earlier) => similar(earlier, f)));
    out.push({ level: reviewLevel(dir, first.name), bucket: diffBucket(dir, first.name, second.name), catches, first: first.name, second: second.name });
  }
  return out;
}

function aggregatePairs(pairs: ReviewPair[]): SecondReviewerStats {
  const perGroup = new Map<string, { level: string; bucket: SecondReviewerGroup["bucket"]; pairs: number; onlySecondCatches: number }>();
  let onlySecondCatches = 0;
  for (const { level, bucket, catches } of pairs) {
    if (catches) onlySecondCatches++;
    const key = JSON.stringify([level, bucket]), group = perGroup.get(key) ?? { level, bucket, pairs: 0, onlySecondCatches: 0 };
    group.pairs++; if (catches) group.onlySecondCatches++;
    perGroup.set(key, group);
  }
  const groups = [...perGroup.values()].sort((a, b) => a.level.localeCompare(b.level) || a.bucket.localeCompare(b.bucket))
    .map((g) => ({ ...g, rate: g.pairs ? Math.round(100 * g.onlySecondCatches / g.pairs) : 0 }));
  return { pairs: pairs.length, onlySecondCatches, rate: pairs.length ? Math.round(100 * onlySecondCatches / pairs.length) : 0, groups };
}

/** The archived pairs of issues present in `runs` whose `.orquestra/` folder is gone (a dir, even a stale one, always
 *  wins), kept only when both the pair's review and review2 runs are themselves still in `runs` (the `days` cutoff
 *  already applied by `collectRuns`) — the same rule `reviewPairs` enforces for live issues via `byRun`. */
function archivedReviewPairs(ws: string, runs: Run[]): ReviewPair[] {
  const namesByIssue = new Map<string, Set<string>>();
  for (const r of runs) (namesByIssue.get(r.issue) ?? namesByIssue.set(r.issue, new Set()).get(r.issue)!).add(r.name);
  const out: ReviewPair[] = [];
  for (const [issue, names] of namesByIssue) {
    if (existsSync(join(ws, ".orquestra", issue))) continue;
    const pairs = readArchiveSummary(ws, issue)?.pairs ?? [];
    out.push(...pairs.filter((p) => names.has(p.first) && names.has(p.second)));
  }
  return out;
}

/** Compare paired review/review2 verdicts and summarize findings raised only by the second reviewer. */
export function secondReviewerStats(ws: string, runs: Run[]): SecondReviewerStats {
  return aggregatePairs([...reviewPairs(ws, runs), ...archivedReviewPairs(ws, runs)]);
}

/** One implementation front judged against the classifier it started with: did it need more than the level it got? */
export interface UnderclassFront {
  issue: string; front: string; rounds: number; escalated: boolean; under: boolean;
  level: string; suggestedLevel?: string; classifier: string;
}
export interface UnderclassGroup { key: string; n: number; under: number; rate: number }
export interface UnderclassStats {
  byLevel: UnderclassGroup[]; byClassifier: UnderclassGroup[];
  overrides: { n: number; overridden: number; rate: number }; // explicit --level vs a classifier suggestion, when both exist
}

/** "<agent>/<model>", or "manual" when the job has no classifier suggestion (an explicit `--level`, no classifier
 *  configured, or a job file from before #272). */
const classifierLabel = (job: Obj): string =>
  typeof job.classifierAgent === "string" && job.classifierAgent && typeof job.classifierModel === "string" && job.classifierModel
    ? `${job.classifierAgent}/${job.classifierModel}` : "manual";

/** Implementation fronts of the workspace's issue history, each read against its `impl-<front>.job.json` for the level
 *  it ran at. A front is under-classified when one of its review follow-ups actually escalated effort (`fronts()`'s
 *  `escalated`, recorded by src/commands/agent.ts when a round's effort tops the round it followed — a fix at the
 *  same effort, or already at the cap, does not count) or it reached `underclassRounds` review rounds (src/rounds.ts
 *  `fronts()`, reused as is — rounds and follow-ups are not recomputed here). */
export function underclassFronts(ws: string, days: number, underclassRounds = 2): UnderclassFront[] {
  const cutoff = Date.now() - days * 86400_000;
  const base = join(ws, ".orquestra");
  let dirs: string[];
  try { dirs = readdirSync(base).filter((d) => !d.startsWith(".")); } catch { return []; }
  const out: UnderclassFront[] = [];
  for (const issue of dirs) {
    const dir = join(base, issue);
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const f of fronts(dir, names)) {
      if (f.last < cutoff) continue;
      let job: Obj;
      try { job = JSON.parse(read(join(dir, `impl-${f.name}.job.json`))); } catch { continue; }
      out.push({ issue, front: f.name, rounds: f.rounds, escalated: f.escalated, under: f.escalated || f.rounds >= underclassRounds,
        level: typeof job.level === "string" && job.level ? job.level : "?",
        suggestedLevel: typeof job.suggestedLevel === "string" ? job.suggestedLevel : undefined,
        classifier: classifierLabel(job) });
    }
  }
  return out;
}

function groupUnderclass(fs: UnderclassFront[], key: (f: UnderclassFront) => string): UnderclassGroup[] {
  const by = new Map<string, { n: number; under: number }>();
  for (const f of fs) {
    const g = by.get(key(f)) ?? { n: 0, under: 0 };
    g.n++; if (f.under) g.under++;
    by.set(key(f), g);
  }
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([k, g]) => ({ key: k, n: g.n, under: g.under, rate: Math.round(100 * g.under / g.n) }));
}

/** Under-classification rate per level and per classifier (agent+model, or "manual"), plus how often an explicit
 *  `--level` overrode a classifier suggestion. */
export function underclassStats(ws: string, days: number, underclassRounds = 2): UnderclassStats {
  const all = underclassFronts(ws, days, underclassRounds);
  const suggested = all.filter((f) => f.suggestedLevel);
  const overridden = suggested.filter((f) => f.suggestedLevel !== f.level).length;
  return { byLevel: groupUnderclass(all, (f) => f.level), byClassifier: groupUnderclass(all, (f) => f.classifier),
    overrides: { n: suggested.length, overridden, rate: suggested.length ? Math.round(100 * overridden / suggested.length) : 0 } };
}

export const ARCHIVE_DIR = ".archive";
export const ARCHIVE_VERSION = 1;
export interface ArchiveSummary { v: typeof ARCHIVE_VERSION; runs: Run[]; pairs: ReviewPair[] }

/** Issue IDs with an archive summary under `.orquestra/.archive/` (whether or not their folder also still exists). */
export function archivedIssues(ws: string): string[] {
  const dir = join(ws, ".orquestra", ARCHIVE_DIR);
  try { return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)); } catch { return []; }
}

/** The exact-cased name of the archived issue matching `id` (case-insensitive), if any. */
export function findArchivedIssue(ws: string, id: string): string | undefined {
  return archivedIssues(ws).find((i) => i.toLowerCase() === id.toLowerCase());
}

/** The archive summary of `issue`, or undefined when there is none or it fails to parse. */
export function readArchiveSummary(ws: string, issue: string): ArchiveSummary | undefined {
  try {
    const s = JSON.parse(read(join(ws, ".orquestra", ARCHIVE_DIR, `${issue}.json`))) as ArchiveSummary;
    return s.v === ARCHIVE_VERSION ? s : undefined;
  } catch { return undefined; }
}

/** What `orq gc` needs to archive `issue` and keep `orq stats`/`orq pick`/`orq board` unchanged: every run ever recorded
 *  for it (the `days` window is applied later, against each run's `start`) and its review/review2 pairs, computed while
 *  the folder still exists on disk. */
export function buildArchiveSummary(ws: string, issue: string, maxRounds: number): ArchiveSummary {
  const runs = collectIssueRuns(ws, issue, -Infinity);
  attachDesignRecords(ws, runs);
  setApproved(ws, runs);
  judge(ws, runs, maxRounds);
  return { v: ARCHIVE_VERSION, runs, pairs: reviewPairs(ws, runs) };
}
