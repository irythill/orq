/** Collects review findings and follow-up rounds from `.orquestra/<ID>/` for the rounds command and its limit gate. */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { gh } from "./ci.js";

export type Level = "ok" | "warn" | "stop";
export interface Finding { round: number; severity: string; file: string; title: string; review?: string; design?: boolean; designAction?: "add" | "remove" }
export interface Repeat { file: string; title: string; rounds: number[] }
export interface RoundTime { round: number; secs: number }
export interface Metrics {
  issue: string; rounds: number; max: number; secs: number; perRound: RoundTime[];
  findings: number; bySeverity: Record<string, number>; invalid: number; repeats: Repeat[]; level: Level; reasons: Reason[];
  design?: DesignMetrics[];
  followups?: Record<string, number>; // -R follow-ups per reason; only "review" counts in `rounds`
  fronts?: Front[]; // when the folder has implementer sessions; `rounds` is then the highest of the open ones
}
export type FrontState = "open" | "merged" | "superseded";
/** One implementer line of work (impl-<name>, its sessions and reviews). start/last are epoch ms; start is unknown without
 *  impl-<name>.md or a logged follow-up. */
/** `escalated`: a review follow-up (`orq pick fix --same`) whose effort actually went up from the round it followed
 *  (src/commands/agent.ts, #272) — not just any follow-up; a fix at the same effort, or already at the cap, does not. */
export interface Front { name: string; rounds: number; followups: Record<string, number>; escalated: boolean; state: FrontState; start?: number; last: number; fresh?: string }
/** Why the level is not ok: a code plus numbers, translated where it is shown (orq rounds), kept as is in --json. */
export interface Reason { code: "over_max" | "at_max" | "same_finding" | "repeated" | "fresh" | "slow"; n: number; max?: number; rounds?: number[] }
export interface Facts { rounds: number; max: number; perRound: RoundTime[]; findings: Finding[]; secs: number; invalid?: number }

export interface DesignReview {
  review: string; round: number; agent: string; model: string; changedLines: number;
  enabled: boolean; findings: number; accepted: number; ignored: number; invalid: number; add: number; remove: number; extraRounds: number;
}
export interface DesignMetrics {
  agent: string; model: string; reviews: number; findings: number; perReview: number; changedLines: number; per100Lines: number | null;
  accepted: number; ignored: number; acceptanceRate: number | null; invalid: number; invalidRate: number | null;
  add: number; remove: number; extraRounds: number;
}

export const SIMILAR_FILE = 0.4; // token overlap needed when both findings name the same file
export const SIMILAR_LOOSE = 0.6; // ... when a file is missing on either side
export const SLOW_FACTOR = 2; // a round this many times slower than the median of the others is flagged
export const SLOW_MIN_SECS = 600; // ... but only if it also took at least this long
export const REPEAT_WARN = 2; // a finding seen in this many reviews: warn
export const REPEAT_STOP = 3; // ... in this many: stop (it came back after two fix rounds)
export const FRESH_WARN = 2; // fix rounds whose review brings heavy findings never seen before: the branch is too big, split it
export const HEAVY = new Set(["blocker", "major", "critical"]); // only these count towards repeats and the alert

const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
const STOP = new Set(["the", "a", "an", "of", "in", "on", "to", "is", "are", "and", "or", "for", "with", "not", "no", "this", "that", "it",
  "de", "do", "da", "o", "os", "as", "um", "uma", "em", "no", "na", "para", "com", "que", "se", "não"]);

const words = (s: string) => new Set(s.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ").split(" ").filter((w) => w.length > 2 && !STOP.has(w)));

const SEV: Record<string, string> = { // looked up with Object.hasOwn: "constructor" and friends are not severities
 
  bloqueante: "blocker", bloqueador: "blocker", blocker: "blocker", critico: "critical", critical: "critical",
  importante: "major", important: "major", major: "major", menor: "minor", minor: "minor",
  sugestao: "suggestion", suggestion: "suggestion", nit: "nit",
};
const fold = (w: string) => w.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const URL = /^[a-z][a-z0-9+.-]*:\/\//i;
// GitHub-style ".../blob/<ref>/<path>" → "<path>" (no query, no #L4), so URL mentions match plain-path mentions.
const blobPath = (u: string) => /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/[^/]+\/[^/]+\/blob\/[^/]+\/([^#?\s)]+)/i.exec(u)?.[1];
const LINK = /\[([^\]]*)\]\(([^)\s]*)\)/g;
// Reviews run in a different worktree per round (".worktrees/<repo>-<id>.review-<pid>/"): drop it so the same file matches across rounds.
const repoRel = (f: string) => f.replace(/\\/g, "/").replace(/^.*\.worktrees\/[^/]+\//, "");

const BOLD_TAG = /^\*\*\[(blocker|major|minor|nit|suggestion|important|critical)\](?=[ \t]+(?!\*\*)\S.*?\*\*)/i;
const TAG = /(?<![\\*])\[(blocker|major|minor|nit|suggestion|important|critical)\]/i;
const DESIGN_TAG = /(?:\*\*)?\[design(?::(add|remove))?\](?:\*\*)?/i;
const CODE_SPAN = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
// A tag written as inline code at the start of an item ("`[blocker]` ..."), as some models echo the prompt's formatting.
// It counts only when the item then names a bold title, a link or a file:line, so a sentence about the tag stays prose.
const CODE_TAG = /^(`+)(\[(?:blocker|major|minor|nit|suggestion|important|critical|design(?::(?:add|remove))?)\])\1(?=.*(?:\*\*\S|\]\(|[\w@./\\-]+\.\w+:\d))/i;
const RESOLUTION = /^\*\*\s*(NOT\s+RESOLVED|NÃO\s+RESOLVIDO|RESOLVED|RESOLVIDO)\s*\*\*/i;
// A numbered item whose ordinal is itself bold ("**1. [blocker]** ..."), so the ordinal never reaches LIST_ITEM.
const NUM_BOLD = /^\s*\*\*\s*\d+[.)]\s*/;

/** Extract the target and display title from the text after a finding label. */
function finding(round: number, severity: string, rest: string, designAction?: "add" | "remove"): Finding {
  const byTarget = rest.replace(LINK, (_, t, p) => ` ${URL.test(p) ? blobPath(p) ?? t : repoRel(p)} `)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (u) => ` ${blobPath(u) ?? ""} `);
  const m = /([\w@./\\-]+\.\w+)(?::\d+(?:[-\u2013]\d+)?)?/.exec(byTarget);
  const file = m ? repoRel(m[1]) : "";
  return { round, severity, file, title: rest.replace(LINK, "$1").replace(/[`*_]/g, "").replace(/\s+/g, " ").trim(),
    ...(severity === "design" ? { design: true, ...(designAction ? { designAction } : {}) } : {}) };
}

/** One review item → finding. Only tagged severities or explicit unresolved-item labels count. */
export function parseFindings(text: string, round: number): Finding[] {
  const out: Finding[] = [];
  for (const line of text.split("\n")) {
    const list = LIST_ITEM.exec(line);
    const numBold = !list ? NUM_BOLD.exec(line) : null;
    const item = (list?.[1] ?? (numBold ? line.slice(numBold[0].length) : line.trimStart())).replace(CODE_TAG, "$2");
    const resolution = RESOLUTION.exec(item);
    if (resolution) {
      if (/NOT\s+RESOLVED|NÃO\s+RESOLVIDO/i.test(resolution[1])) {
        const rest = item.slice(resolution[0].length).replace(/^\s*[—–:-]?\s*/, "");
        out.push(finding(round, "blocker", rest));
      }
      continue;
    }
    const designTag = DESIGN_TAG.exec(item.replace(CODE_SPAN, (span) => " ".repeat(span.length)));
    if (designTag && designTag.index === 0) {
      const rest = item.slice(0, designTag.index) + " " + item.slice(designTag.index + designTag[0].length);
      out.push(finding(round, "design", rest, designTag[1]?.toLowerCase() as "add" | "remove" | undefined));
      continue;
    }
    const boldTag = BOLD_TAG.exec(item);
    if (!list && !numBold && !boldTag && !item.startsWith("[")) continue;
    const sevOf = (w?: string) => { const k = fold(w ?? ""); return Object.hasOwn(SEV, k) ? SEV[k] : undefined; };
    let m0 = /^\*\*\s*(\p{L}+)/u.exec(item); // a leading bold severity wins over a [tag]
    if (!sevOf(m0?.[1])) m0 = boldTag ?? TAG.exec(item.replace(CODE_SPAN, (span) => " ".repeat(span.length)));
    const sev = sevOf(m0?.[1]);
    if (!m0 || !sev || (!list && !numBold && m0.index !== 0)) continue;
    const rest = item.slice(0, m0.index) + " " + item.slice(m0.index + m0[0].length);
    out.push(finding(round, sev, rest));
  }
  return out;
}

// An explicit "nothing to fix" verdict, PT or EN, on a line of its own or as a heading/label.
const APPROVED = /^\s*(?:[#>*_`-]+\s*)*(?:verdict|veredito|status|resultado)?\s*[:—-]?\s*\**\s*(approved|approve|lgtm|aprovad[oa]|no (?:blocking )?(?:findings|issues|blockers)|no new (?:findings|blockers?(?:\s+or\s+suggestions?)?)|nenhum (?:achado|problema|blocker|bloqueante)|sem (?:achados|bloqueantes|blockers))\b/im;
// An explicit rejection verdict, PT or EN — always a verdict, never an approval.
const CHANGES_REQUESTED = /^\s*(?:[#>*_`-]+\s*)*(?:verdict|veredito|status|resultado)?\s*[:—-]?\s*\**\s*(changes requested|change requested|request changes|rejected|rejeitado|mudan[çc]as solicitadas)\b/im;

/** Does a review answer contain a finding, an explicit approval or rejection, or a formatted resolution item? */
export function hasVerdict(text: string): boolean {
  return parseFindings(text, 0).length > 0 || APPROVED.test(text) || CHANGES_REQUESTED.test(text)
    || text.split("\n").some((line) => RESOLUTION.test(LIST_ITEM.exec(line)?.[1] ?? line.trimStart()));
}

/** Did the reviewer explicitly approve, with no blocking finding? */
export function reviewApproved(text: string): boolean {
  return APPROVED.test(text) && !parseFindings(text, 0).some((f) => f.severity === "blocker");
}

/** Same finding? Same file (when both name one) and enough shared words; without a file, a stricter overlap. */
export function similar(a: Pick<Finding, "file" | "title">, b: Pick<Finding, "file" | "title">): boolean {
  const wa = words(a.title), wb = words(b.title);
  if (!wa.size || !wb.size) return false;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  const j = inter / (wa.size + wb.size - inter), both = a.file && b.file;
  if (both && a.file !== b.file) return false;
  return j >= (both ? SIMILAR_FILE : SIMILAR_LOOSE);
}

/** Paths with text changes in a fix diff, including files deleted by the fix. */
function fixDiffFiles(diff: string): Set<string> {
  const files = new Set<string>();
  for (const [, before, after] of diff.matchAll(/^--- (?:a\/([^\r\n]+)|\/dev\/null)\r?\n\+\+\+ (?:b\/([^\r\n]+)|\/dev\/null)\r?\n@@ /gm)) {
    if (before) files.add(before.trimEnd());
    if (after) files.add(after.trimEnd());
  }
  return files;
}

/** Per-review rubric outcomes from the saved answer, pick, diff and human judgments in an issue folder. */
export function designReviewRecords(dir: string, names = readdirSync(dir)): DesignReview[] {
  const fixes = new Set(names.map((n) => /^fix-(\d+)\.md$/.exec(n)?.[1]).filter((n): n is string => n !== undefined));
  const source = names.flatMap((name) => {
    const match = /^(review2?-.+?)(?:-(\d+))?\.out\.md$/.exec(name);
    if (!match) return [];
    const n = match[2] !== undefined && fixes.has(match[2]) ? Number(match[2]) : 0;
    const review = name.replace(/\.out\.md$/, ""), parsed = parseFindings(read(join(dir, name)), n);
    const invalid = readInvalid(dir).get(review) ?? new Set<number>();
    const overrides = readSeverity(dir).get(review) ?? new Map<number, string>();
    const design = parsed.flatMap((f, i) => f.design ? [{ ...f, severity: overrides.get(i + 1) ?? f.severity, invalid: invalid.has(i + 1) }] : []);
    const diff = read(join(dir, `${review}.diff`));
    const changedLines = diff.split(/\r?\n/).reduce((count, line) => count + (line.startsWith("+") && !line.startsWith("+++")
      || line.startsWith("-") && !line.startsWith("---") ? 1 : 0), 0);
    const pickName = names.includes(`${review}.pick`) ? `${review}.pick` : `${review.replace(/-\d+$/, "")}.pick`;
    const pick = read(join(dir, pickName));
    const agent = /(?:^|\s)-a\s+(\S+)/.exec(pick)?.[1] ?? "?";
    const rawModel = /(?:^|\s)-m\s+(\S+)/.exec(pick)?.[1] ?? "?";
    const model = rawModel.split("/").pop() ?? "?";
    const prompt = read(join(dir, `${review}.prompt.md`));
    return [{ name, review, stem: review.replace(/-\d+$/, ""), round: n, agent: agent === "agy" ? "antigravity" : agent,
      model, changedLines, design, enabled: /design rubric\b/i.test(prompt) || design.length > 0 }];
  });
  return source.map((current) => {
    const followup = current.design.length ? source.filter((next) => next.stem === current.stem && next.round > current.round
      && (!existsSync(join(dir, `${next.review}.done`)) || /\bstatus=ok\b/.test(read(join(dir, `${next.review}.done`))))
      && hasVerdict(read(join(dir, next.name))))
      .sort((a, b) => a.round - b.round)[0] : undefined;
    const changedFiles = followup ? fixDiffFiles(read(join(dir, `fix-${followup.round}.diff`))) : undefined;
    let findings = current.design.length, accepted = 0, ignored = 0, invalid = 0, add = 0, remove = 0, promoted = false;
    for (const f of current.design) {
      if (f.invalid) { invalid++; continue; }
      if (f.designAction === "add") add++;
      if (f.designAction === "remove") remove++;
      const raised = HEAVY.has(f.severity);
      promoted ||= raised;
      const fixed = followup && changedFiles?.has(f.file.replace(/^\.\//, ""))
        && !followup.design.some((later) => !later.invalid && similar(f, later));
      if (raised || fixed) accepted++; else ignored++;
    }
    return { review: current.review, round: current.round, agent: current.agent, model: current.model,
      changedLines: current.changedLines, enabled: current.enabled, findings, accepted, ignored, invalid, add, remove,
      extraRounds: promoted && fixes.has(String(current.round + 1)) ? 1 : 0 };
  });
}

/** Combines per-review outcomes by reviewer and model. */
export function summarizeDesignReviews(reviews: DesignReview[]): DesignMetrics[] {
  const groups = new Map<string, DesignReview[]>();
  for (const review of reviews) {
    const key = JSON.stringify([review.agent, review.model]);
    groups.set(key, [...(groups.get(key) ?? []), review]);
  }
  return [...groups.entries()].map(([key, rows]) => {
    const [agent, model] = JSON.parse(key) as [string, string];
    const sum = (k: keyof DesignReview) => rows.reduce((n, row) => n + Number(row[k]), 0);
    const findings = sum("findings"), accepted = sum("accepted"), ignored = sum("ignored"), invalid = sum("invalid"), changedLines = sum("changedLines");
    const pct = (n: number, d: number) => d ? Math.round(100 * n / d) : null;
    return { agent, model, reviews: rows.length, findings, perReview: Math.round(100 * findings / rows.length) / 100,
      changedLines, per100Lines: changedLines ? Math.round(10_000 * findings / changedLines) / 100 : null,
      accepted, ignored, acceptanceRate: pct(accepted, accepted + ignored), invalid, invalidRate: pct(invalid, findings),
      add: sum("add"), remove: sum("remove"), extraRounds: sum("extraRounds") };
  }).sort((a, b) => a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
}

/** Findings that reappear in more than one round. Each group is matched against its first member. */
export function repeats(fs: Finding[]): Repeat[] {
  const groups: Finding[][] = [];
  for (const f of [...fs].sort((a, b) => a.round - b.round)) {
    const g = groups.find((x) => similar(x[0], f));
    if (g) g.push(f); else groups.push([f]);
  }
  return groups.map((g) => ({ file: g[0].file, title: g[0].title, rounds: [...new Set(g.map((x) => x.round))] }))
    .filter((r) => r.rounds.length >= REPEAT_WARN);
}

/** Fix rounds (k ≥ 1) whose review raised a heavy finding not similar to any earlier one: a reviewer re-reading a big branch. */
export function freshRounds(fs: Finding[]): number[] {
  const out = new Set<number>();
  for (const f of fs) if (f.round > 0 && !fs.some((e) => e.round < f.round && similar(e, f))) out.add(f.round);
  return [...out].sort((a, b) => a - b);
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

/** Fix rounds far above the median of the other fix rounds (round 0 is the implementation: never compared; needs 3 fix rounds). */
export function slowRounds(all: RoundTime[]): number[] {
  const per = all.filter((r) => r.round > 0);
  if (per.length < 3) return [];
  return per.filter((r) => r.secs >= SLOW_MIN_SECS && r.secs > SLOW_FACTOR * median(per.filter((x) => x !== r).map((x) => x.secs))).map((r) => r.round);
}

/** The pure part: facts from the files → numbers, alert level and why. */
export function metrics(issue: string, f: Facts): Metrics {
  const heavy = f.findings.filter((x) => HEAVY.has(x.severity)), reps = repeats(heavy), reasons: Reason[] = [];
  let level: Level = "ok";
  const raise = (l: Level, why: Reason) => { reasons.push(why); if (l === "stop" || level === "ok") level = l; };
  if (f.rounds > f.max) raise("stop", { code: "over_max", n: f.rounds, max: f.max });
  else if (f.rounds >= f.max && f.max > 0) raise("warn", { code: "at_max", n: f.rounds, max: f.max });
  const worst = Math.max(0, ...reps.map((r) => r.rounds.length));
  if (worst >= REPEAT_STOP) raise("stop", { code: "same_finding", n: worst });
  else if (reps.length) raise("warn", { code: "repeated", n: reps.length });
  const fresh = freshRounds(heavy);
  if (fresh.length >= FRESH_WARN) raise("warn", { code: "fresh", n: fresh.length, rounds: fresh });
  const slow = slowRounds(f.perRound);
  if (slow.length) raise("warn", { code: "slow", n: slow.length, rounds: slow });
  const bySeverity: Record<string, number> = {};
  for (const finding of f.findings) bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
  return { issue, rounds: f.rounds, max: f.max, secs: f.secs, perRound: f.perRound, findings: f.findings.length + (f.invalid ?? 0), bySeverity, invalid: f.invalid ?? 0, repeats: reps, level, reasons };
}

/** Rounds of an issue folder: the highest counter of an open front; with no front (no .rounds-* file), the highest
 *  fix-<n>.md. Shared by `orq rounds` and the -F gate. */
export function countRounds(dir: string, names: string[], merged?: (front: string) => boolean): number {
  const fs = fronts(dir, names, merged);
  if (fs.length) return Math.max(0, ...fs.filter((f) => f.state === "open").map((f) => f.rounds));
  return Math.max(0, ...names.map((f) => Number(/^fix-(\d+)\.md$/.exec(f)?.[1] ?? 0)));
}

/** review[-2]-<x>[-<n>|-<n>b|-b].out.md → the front it reviews. */
export function frontOfReview(file: string, names: Set<string>): string | undefined {
  const x = /^review2?-(.+)\.out\.md$/.exec(file)?.[1];
  if (!x) return undefined;
  if (names.has(x)) return x;
  const y = x.replace(/-(\d+[a-z]?|[a-z]|final)$/, "");
  return names.has(y) ? y : undefined;
}

/** The fronts of an issue folder, from its .rounds-<session> files: a session is named by the impl-<name>.id holding it,
 *  else by the prefix its log names. Sessions of one name (a replaced implementer) are one front. `merged(name)` is only
 *  asked about fronts still open after the superseded check (it may run git). */
export function fronts(dir: string, names: string[], merged?: (front: string) => boolean): Front[] {
  const mt = (n: string) => { try { return statSync(join(dir, n)).mtimeMs; } catch { return 0; } };
  const owner = new Map<string, string>();
  for (const n of names) { const f = /^impl-(.+)\.id$/.exec(n)?.[1], s = f && read(join(dir, n)).trim(); if (f && s) owner.set(s, f); }
  const by = new Map<string, Front>();
  for (const s of new Set(names.map((n) => /^\.rounds-(.+?)(?:\.log)?$/.exec(n)?.[1]).filter((s): s is string => !!s))) {
    const log = read(join(dir, `.rounds-${s}.log`)).split("\n").map((l) => l.split(" ")).filter((l) => l[1]);
    const name = owner.get(s) ?? log.at(-1)?.[2]?.replace(/^impl-/, "") ?? s.slice(0, 8);
    const f = by.get(name) ?? { name, rounds: 0, followups: {}, escalated: false, state: "open" as FrontState, last: 0 };
    f.rounds = Math.max(f.rounds, Number(read(join(dir, `.rounds-${s}`))) || 0);
    const ts = log.map((l) => Date.parse(l[0])).filter((t) => !Number.isNaN(t));
    for (const l of log) { f.followups[l[1]] = (f.followups[l[1]] ?? 0) + 1; if (l[3] === "escalated") f.escalated = true; }
    if (ts.length) f.start = Math.min(f.start ?? Infinity, ...ts);
    f.last = Math.max(f.last, mt(`.rounds-${s}`), mt(`.rounds-${s}.log`), ...ts);
    by.set(name, f);
  }
  for (const n of names.filter((name) => name.endsWith(".job.json"))) {
    const prefix = n.slice(0, -9), idFile = `${prefix}.id`;
    let job: { fresh?: string };
    try { job = JSON.parse(read(join(dir, n))) as { fresh?: string }; } catch { continue; }
    if (!job.fresh) continue;
    const name = prefix.replace(/^impl-/, "");
    const f = by.get(name) ?? { name, rounds: 0, followups: {}, escalated: false, state: "open" as FrontState, last: 0 };
    f.fresh = job.fresh;
    f.start = Math.min(f.start ?? Infinity, mt(idFile) || mt(n));
    f.last = Math.max(f.last, mt(`${prefix}.done`), mt(`${prefix}.job.json`));
    by.set(name, f);
  }
  const known = new Set(by.keys());
  for (const n of names) {
    const own = [...known].find((f) => n.startsWith(`impl-${f}.`) || n.startsWith(`verify-${f}.`)) ?? frontOfReview(n, known);
    if (!own) continue;
    const f = by.get(own)!;
    f.last = Math.max(f.last, mt(n));
    if (n === `impl-${own}.md`) f.start = Math.min(f.start ?? Infinity, mt(n));
  }
  const all = [...by.values()];
  for (const f of all) {
    if (all.some((g) => g !== f && g.start !== undefined && g.start > f.last)) f.state = "superseded";
    else if (merged?.(f.name)) f.state = "merged";
  }
  return all;
}

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", timeout: 15_000 });
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/** Did front <name> of an issue folder land? Its worktree (impl-<name>.job.json) is clean and its head commit is on a remote
 *  branch other than its own, or its content is already in the remote default branch (a squash), or gh has a merged PR of
 *  its branch at that head. Local refs only, no fetch. With the worktree gone, the head of impl-<name>.refs is looked up
 *  in the workspace's repos. */
export function frontMerged(ws: string, dir: string, name: string): boolean {
  let wt: string | undefined;
  try { wt = String(JSON.parse(read(join(dir, `impl-${name}.job.json`))).dir ?? ""); } catch { /* no job file */ }
  if (!wt || !existsSync(wt)) wt = undefined;
  if (wt && git(wt, "status", "--porcelain") !== "") return false;
  const head = (wt && git(wt, "rev-parse", "HEAD")) || /\bhead=([0-9a-f]{7,40})\b/.exec(read(join(dir, `impl-${name}.refs`)))?.[1];
  if (!head) return false;
  let repos: string[] = [];
  try { repos = readdirSync(ws).map((d) => join(ws, d)).filter((d) => existsSync(join(d, ".git"))); } catch { /* no workspace */ }
  const repo = wt ?? repos.find((r) => git(r, "cat-file", "-e", `${head}^{commit}`) !== undefined);
  if (!repo) return false;
  const branch = wt && git(wt, "symbolic-ref", "--short", "-q", "HEAD");
  const holders = (git(repo, "for-each-ref", "--contains", head, "--format=%(refname)", "refs/remotes") ?? "").split("\n")
    .filter((r) => r && !r.endsWith("/HEAD") && !(branch && r.endsWith(`/${branch}`)));
  if (holders.length) return true;
  const base = git(repo, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"), tree = base && git(repo, "rev-parse", `${base}^{tree}`);
  if (tree && git(repo, "merge-tree", "--write-tree", base, head) === tree) return true;
  if (!branch) return false;
  const pr = gh(repo, ["pr", "list", "--head", branch, "--state", "merged", "--json", "headRefOid", "--limit", "5"]);
  try { return pr.status === 0 && (JSON.parse(pr.stdout) as { headRefOid?: string }[]).some((p) => p.headRefOid === head); } catch { return false; }
}

/** Follow-ups per reason (review|verify|unblock|external) from the .rounds-<session>.log files `orq agent -R` appends to. */
export function roundReasons(dir: string, names: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of names) {
    if (!/^\.rounds-.+\.log$/.test(f)) continue;
    for (const line of read(join(dir, f)).split("\n")) { const r = line.split(" ")[1]; if (r) out[r] = (out[r] ?? 0) + 1; }
  }
  return out;
}

/** The impure part: read .orquestra/<issue>/. undefined when the issue has no fix or review files at all.
 *  gitMerged: also retire fronts whose work landed (frontMerged, runs git and maybe gh); without it only superseded ones. */
export function collectRounds(ws: string, issue: string, max: number, gitMerged = false, outputDir?: string): Metrics | undefined {
  const dir = outputDir ?? join(ws, ".orquestra", issue);
  let names: string[];
  try { names = readdirSync(dir); } catch { return undefined; }
  const mt = (n: string) => statSync(join(dir, n)).mtimeMs;
  const fixes = new Map<number, number>(), reviews = new Map<number, string[]>();
  for (const n of names) {
    const fx = /^fix-(\d+)\.md$/.exec(n);
    if (fx) fixes.set(Number(fx[1]), mt(n));
  }
  for (const n of names) {
    // A trailing -<n> is a round only when fix-<n>.md exists; otherwise it is part of the repo name (round 0).
    const rv = /^review2?-(.+?)(?:-(\d+))?\.out\.md$/.exec(n), k = rv && rv[2] !== undefined && fixes.has(Number(rv[2])) ? Number(rv[2]) : 0;
    if (rv) reviews.set(k, [...(reviews.get(k) ?? []), n]);
  }
  if (!reviews.size && !fixes.size && !names.some((n) => n.endsWith(".job.json"))) return undefined;
  const fs = fronts(dir, names, gitMerged ? (f) => frontMerged(ws, dir, f) : undefined);
  const closed = new Set(fs.filter((f) => f.state !== "open").map((f) => f.name)), known = new Set(fs.map((f) => f.name));
  for (const [k, rs] of reviews) reviews.set(k, rs.filter((n) => !closed.has(frontOfReview(n, known) ?? "")));
  const rounds = fs.length ? Math.max(0, ...fs.filter((f) => f.state === "open").map((f) => f.rounds)) : countRounds(dir, names);
  const all = names.filter((n) => !n.startsWith(".") && !/^(diagnosis|watchdog)-/.test(n)).map(mt), t0 = all.length ? Math.min(...all) : 0, t1 = all.length ? Math.max(...all) : 0;
  // Round k runs from fix-k.md (round 0: the oldest file) to the next fix, the last one to the newest file.
  const starts = [t0, ...Array.from({ length: rounds }, (_, i) => fixes.get(i + 1) ?? NaN)];
  const perRound: RoundTime[] = starts.map((s, k) => {
    const next = k < rounds ? starts[k + 1] : t1;
    return { round: k, secs: Number.isNaN(s) || Number.isNaN(next) ? 0 : Math.max(0, Math.round((next - s) / 1000)) };
  });
  const invalid = readInvalid(dir), severity = readSeverity(dir);
  let invalidCount = 0;
  const findings = [...reviews].flatMap(([k, files]) => files.flatMap((n) => {
    const review = n.replace(/\.out\.md$/, ""), marks = invalid.get(review);
    return parseFindings(read(join(dir, n)), k).flatMap((f, i) => {
      const number = i + 1;
      if (marks?.has(number)) { invalidCount++; return []; }
      f.review = review;
      f.severity = severity.get(review)?.get(number) ?? f.severity;
      return [f];
    });
  }));
  const x = metrics(issue, { rounds, max, perRound, findings, invalid: invalidCount, secs: Math.round((t1 - t0) / 1000) });
  const activeReviews = new Set([...reviews.values()].flat());
  const design = summarizeDesignReviews(designReviewRecords(dir, names).filter((r) => r.enabled && activeReviews.has(`${r.review}.out.md`)));
  const fu = roundReasons(dir, names);
  return { ...x, ...(design.length ? { design } : {}), ...(Object.keys(fu).length ? { followups: fu } : {}), ...(fs.length ? { fronts: fs } : {}) };
}

/** Output folders with job metadata for the given real worktree, including ad hoc folders under .orquestra. */
export function roundFoldersForWorktree(ws: string, worktree: string): string[] {
  let target: string;
  try { target = realpathSync(worktree); } catch { return []; }
  const root = join(ws, ".orquestra"), found = new Set<string>();
  const visit = (dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isFile() && entry.name.endsWith(".job.json")) {
      try {
        const job = JSON.parse(read(join(dir, entry.name))) as { dir?: string };
        if (job.dir && realpathSync(job.dir) === target) found.add(dir);
      } catch { /* stale or malformed job metadata */ }
    }
    for (const entry of entries) if (entry.isDirectory()) visit(join(dir, entry.name));
  };
  visit(root);
  return [...found].sort();
}

export const INVALID_LOG = ".invalid.log";

/** Review prefix → the numbers of its findings marked invalid. */
export function readInvalid(dir: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const line of read(join(dir, INVALID_LOG)).split("\n")) {
    const [rv, n] = line.split(" ");
    if (!rv || !/^\d+$/.test(n ?? "")) continue;
    out.set(rv, (out.get(rv) ?? new Set()).add(Number(n)));
  }
  return out;
}

/** Reads the latest severity override for each review finding; malformed log lines are ignored. */
export function readSeverity(dir: string): Map<string, Map<number, string>> {
  const out = new Map<string, Map<number, string>>();
  for (const line of read(join(dir, SEVERITY_LOG)).split("\n")) {
    const [rv, rawN, rawSeverity, at] = line.split(" ");
    const n = Number(rawN), severity = normalizeSeverity(rawSeverity ?? "");
    if (!rv || !Number.isInteger(n) || n < 1 || !severity || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at ?? "") || Number.isNaN(Date.parse(at))) continue;
    out.set(rv, out.get(rv) ?? new Map());
    out.get(rv)!.set(n, severity);
  }
  return out;
}

/** Normalizes a supported Portuguese or English severity word, or returns undefined. */
export function normalizeSeverity(value: string): string | undefined {
  const k = fold(value);
  return Object.hasOwn(SEV, k) ? SEV[k] : undefined;
}

export const SEVERITY_LOG = ".severity.log";

/** Overrides findings of a review; unknown severities or numbers outside the review are errors. */
export function markSeverity(dir: string, review: string, n: number, rawSeverity: string, why = ""): Finding {
  const fs = parseFindings(read(join(dir, `${review}.out.md`)), 0);
  if (!Number.isInteger(n) || n < 1 || n > fs.length) throw new RangeError(`${review}: ${fs.length} finding(s), no ${n}`);
  const severity = normalizeSeverity(rawSeverity);
  if (!severity) throw new RangeError(`unknown severity: ${rawSeverity}`);
  const at = new Date().toISOString(), note = why.replace(/\s+/g, " ").trim();
  appendFileSync(join(dir, SEVERITY_LOG), `${review} ${n} ${severity} ${at}${note ? ` ${note}` : ""}\n`);
  return { ...fs[n - 1], severity };
}

/** Marks findings of a review invalid; returns the marked ones (numbers outside the review are an error). */
export function markInvalid(dir: string, review: string, ns: number[], why = ""): Finding[] {
  const fs = parseFindings(read(join(dir, `${review}.out.md`)), 0);
  const bad = ns.filter((n) => !Number.isInteger(n) || n < 1 || n > fs.length);
  if (bad.length) throw new RangeError(`${review}: ${fs.length} finding(s), no ${bad.join(", ")}`);
  const at = new Date().toISOString(), note = why.replace(/\s+/g, " ").trim();
  appendFileSync(join(dir, INVALID_LOG), ns.map((n) => `${review} ${n} ${at}${note ? ` ${note}` : ""}\n`).join(""));
  return ns.map((n) => fs[n - 1]);
}

/** Cheap change signature of an issue folder (names + mtimes, no reads) for caching collectRounds between redraws. */
export function roundsSig(ws: string, issue: string): string {
  const dir = join(ws, ".orquestra", issue);
  try { return readdirSync(dir).filter((n) => /^(fix-\d+\.(?:md|diff)|review2?-.+\.(?:out\.md|pick|diff|prompt\.md|done)|\.rounds-.+|\.invalid\.log|\.severity\.log|impl-.+\.(?:md|id))$/.test(n)).map((n) => `${n}:${statSync(join(dir, n)).mtimeMs}`).join("|"); } catch { return ""; }
}

/** Board marker: "r2/2 ⚠", "r3/2 ✗"; just "r1/2" when ok. */
export const mark = (x: Pick<Metrics, "rounds" | "max" | "level">) =>
  `r${x.rounds}/${x.max}${x.level === "warn" ? " ⚠" : x.level === "stop" ? " ✗" : ""}`;
