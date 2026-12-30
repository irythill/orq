/**
 * CI/CD signal for open PRs on issue worktrees, for `orq ci` and the board's CI column. Each issue
 * directory under .orquestra is matched to its worktree's branch, and that branch's PR checks (`gh pr
 * view`) are aggregated into queued | running | passed | failed | none. Cached in the state dir
 * (board/ci.json), like quota: `orq board` never blocks on `gh` and relies on a background collection
 * for a stale cache, while `orq ci` collects in the foreground and prints the result directly.
 * On a transition to passed or failed: a herdr desktop notification, and on failed a line to the
 * owning conductor, gated by `${state}:${head SHA}` so a repeat collection of the same commit doesn't
 * re-notify, but a new still-red commit does.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "./spawn.js";
import { canTakeOver } from "./commands/claim.js";
import { writeAtomic } from "./fsutil.js";
import { persistCiEvent } from "./inbox.js";
import { issueFromName, issuePattern } from "./issue.js";
import { alive } from "./lock.js";
import { stateDir } from "./paths.js";
import { notify } from "./testrun.js";

export type CiState = "queued" | "running" | "passed" | "failed" | "none";
export interface CiEntry { ws: string; issue: string; repo: string; branch: string; pr?: number; sha?: string; state: CiState; bot?: { login: string; sha: string; at: string }; notified?: string; notifiedBot?: string;
  /** A per-entry transition counter, incremented with every news item persisted to the durable inbox (src/inbox.ts's
   *  `ciEventId`), so a repeated transition on the same commit still gets a fresh event id each time. */
  seq?: number; at: number }

/** The durable inbox's event line for a CI transition (both `failed` and the new `passed`). */
const ciLine = (issue: string, repo: string, state: CiState, sha: string): string => `[ORQ CI] ${issue} ${repo} ${state} (${sha.slice(0, 7)})`;

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
const output = (cwd: string, ...args: string[]) => { const r = git(cwd, ...args); return r.status === 0 ? r.stdout.trim() : undefined; };
// ORQ_GH may be a .js file (tests: a fake gh that also runs on Windows), as orq gc already does it.
export const gh = (cwd: string, args: string[]) => {
  const bin = process.env.ORQ_GH || "gh";
  return bin.endsWith(".js") ? spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", timeout: 15_000 })
    : spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 15_000 });
};

export const cacheFile = () => join(stateDir(), "board", "ci.json");

export function loadCache(): CiEntry[] {
  try { return JSON.parse(readFileSync(cacheFile(), "utf8")) as CiEntry[]; } catch { return []; }
}

export function saveCache(entries: CiEntry[]): void { writeAtomic(cacheFile(), JSON.stringify(entries, null, 1)); }

// A per-workspace "collected at" marker, separate from ci.json: collectCi() writes no cache entry for a workspace
// with no issue worktree that has an open PR, so ci.json alone can't tell "never collected" apart from
// "collected, found nothing" — the board would otherwise relaunch the collector every redraw forever in the
// latter case. Keyed by a hash of the workspace path since it doubles as a file name.
const wsKey = (ws: string) => createHash("sha1").update(ws).digest("hex").slice(0, 16);
const collectedFile = (ws: string) => join(stateDir(), "board", "ci", `${wsKey(ws)}.at`);

export function markCollected(ws: string, at: number): void { writeAtomic(collectedFile(ws), String(at)); }

/** When `ws` was last collected (collectCi ran for it, even if it found nothing), else undefined if never. */
export function collectedAt(ws: string): number | undefined {
  try { const n = Number(readFileSync(collectedFile(ws), "utf8")); return Number.isFinite(n) ? n : undefined; }
  catch { return undefined; }
}

/** Issues with matching worktree branches, resolving a live current or last owner only for those issues.
 *  `recordedOwner` is that same current-else-last identity but EVEN IF it isn't alive right now — liveness only
 *  decides the transport (`owner`/`kind`, used for herdr-notify vs. a plain fallback); an inbox event (src/inbox.ts)
 *  must still be addressed to it, so an offline conductor can find it later with `orq inbox`. No recorded owner at
 *  all (never claimed) → `recordedOwner` is also "". */
export function claimedIssues(ws: string, worktrees = listWorktrees(ws), pattern?: string): { id: string; owner: string; kind: string; recordedOwner: string }[] {
  const O = join(ws, ".orquestra"), out: { id: string; owner: string; kind: string; recordedOwner: string }[] = [];
  for (const d of existsSync(O) ? readdirSync(O, { withFileTypes: true }).filter((x) => x.isDirectory() && !x.name.startsWith(".")).map((x) => x.name) : []) {
    if (!issueBranches(ws, d, worktrees, pattern).length) continue;
    const f = join(O, d, "owner");
    const t = existsSync(f) ? readFileSync(f, "utf8").trim() : "";
    const currentAlive = !!t && !canTakeOver(ws, t), lastFile = join(O, d, "last-owner");
    const lastRaw = existsSync(lastFile) ? readFileSync(lastFile, "utf8").trim() : "";
    const last = !currentAlive ? lastRaw : "";
    const chosen = currentAlive ? t : last && !canTakeOver(ws, last) ? last : "";
    const recorded = t || lastRaw;
    out.push({ id: d, owner: /pane=(\S+)/.exec(chosen)?.[1] ?? "", kind: /kind=(\S+)/.exec(chosen)?.[1] ?? "herdr",
      recordedOwner: /pane=(\S+)/.exec(recorded)?.[1] ?? "" });
  }
  return out;
}

/** Every worktree branch in the workspace's repos, one `git worktree list` per repo — called once per workspace
 *  per collection (collectCi memoizes it across issues) rather than once per claimed issue.
 *  A top-level folder can itself be a linked worktree of another repo already in the workspace (its `.git` is a
 *  file, not a directory, e.g. `orq-wt-gc-procs` beside `orq`) — `git worktree list` run from either folder
 *  returns the very same full list for the whole repo, so counting both would list (and later notify/persist
 *  for) every branch twice. Each repository is counted once, keyed by its real git common dir (`rev-parse
 *  --git-common-dir`, resolved to an absolute path so it compares equal regardless of which folder asked), and
 *  reported under the main checkout's folder name when that main checkout is also in the workspace — a linked
 *  worktree whose main checkout lives elsewhere still counts, just under its own folder name. */
export function listWorktrees(ws: string): { repo: string; branch: string }[] {
  if (!existsSync(join(ws, ".worktrees"))) return [];
  const repos = new Map<string, { repoName: string; isMain: boolean }>();
  for (const repoName of readdirSync(ws, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const repo = join(ws, repoName), gitPath = join(repo, ".git");
    if (!existsSync(gitPath)) continue;
    let isMain: boolean;
    try { isMain = statSync(gitPath).isDirectory(); } catch { continue; } // a linked worktree's .git is a file
    const commonDir = output(repo, "rev-parse", "--git-common-dir");
    if (!commonDir) continue;
    // Real path, not just resolved: macOS /tmp → /private/tmp (and similar) means our own path and the one git
    // prints for a linked worktree's main checkout can be the same directory spelled two different ways.
    const abs = resolve(repo, commonDir);
    const key = (() => { try { return realpathSync.native(abs); } catch { return abs; } })();
    const existing = repos.get(key);
    if (!existing || (isMain && !existing.isMain)) repos.set(key, { repoName, isMain });
  }
  const out: { repo: string; branch: string }[] = [];
  for (const { repoName } of repos.values()) {
    const listings = output(join(ws, repoName), "worktree", "list", "--porcelain");
    if (!listings) continue;
    for (const block of listings.split(/\n\n/)) {
      const rec = Object.fromEntries(block.split("\n").map((line) => {
        const i = line.indexOf(" "); return [i < 0 ? line : line.slice(0, i), i < 0 ? "" : line.slice(i + 1)];
      })) as Record<string, string>;
      const branch = rec.branch?.replace(/^refs\/heads\//, "") ?? "";
      if (branch) out.push({ repo: repoName, branch });
    }
  }
  return out;
}

/** The repo + branch an issue's worktree carries, the same match `orq gc` uses: a worktree branch ending in
 *  the issue ID (git.issue_pattern; name prefixes and suffixes are ignored) under <ws>/.worktrees. An issue can have one per repo (several repos in play).
 *  `all` lets a caller looping over several issues pass its own listWorktrees(ws) once instead of one per issue. */
export function issueBranches(ws: string, issue: string, all = listWorktrees(ws), pattern?: string): { repo: string; branch: string }[] {
  return all.filter((b) => issueFromName(b.branch, pattern)?.toLowerCase() === issue.toLowerCase());
}

export interface RollupItem { __typename?: string; status?: string; conclusion?: string; state?: string }
// GitHub's statusCheckRollup mixes CheckRun (status/conclusion) with the legacy commit-status shape
// (StatusContext: just `state`) for repos whose CI posts plain commit statuses (Jenkins, CircleCI…).
// Left unmapped, a StatusContext item would read as still-running forever.
const STATUS_STATE: Record<string, { status: string; conclusion?: string }> = {
  SUCCESS: { status: "COMPLETED", conclusion: "SUCCESS" }, FAILURE: { status: "COMPLETED", conclusion: "FAILURE" },
  ERROR: { status: "COMPLETED", conclusion: "ERROR" }, PENDING: { status: "PENDING" },
};
const normalize = (c: RollupItem): { status?: string; conclusion?: string } =>
  c.__typename === "StatusContext" ? (STATUS_STATE[c.state ?? ""] ?? { status: c.status, conclusion: c.conclusion }) : c;

/** The worst signal across a PR's checks: any failure beats a pending one, which beats still running, which beats
 *  all green; no checks at all (none configured, or not registered yet) reads as "none", not a false "passed". */
export function aggregateChecks(rollup: RollupItem[]): CiState {
  if (!rollup.length) return "none";
  const checks = rollup.map(normalize);
  if (checks.some((c) => ["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "CANCELLED", "ERROR"].includes(c.conclusion ?? ""))) return "failed";
  if (checks.some((c) => c.status === "QUEUED" || c.status === "PENDING" || c.status === "WAITING" || c.status === "REQUESTED")) return "queued";
  if (checks.some((c) => c.status !== "COMPLETED")) return "running";
  return "passed";
}

/** `gh pr view --json number,headRefOid,statusCheckRollup`'s stdout → the PR's number, head SHA and CI state;
 *  no PR (empty/garbage JSON, or no "number") reads as "none". Pure: no network, so it needs no fake gh to test. */
export function parsePrStatus(json: string): { pr?: number; sha?: string; state: CiState } {
  try {
    const j = JSON.parse(json) as { number?: number; headRefOid?: string; state?: string; statusCheckRollup?: RollupItem[] };
    if (!j.number || (j.state && j.state !== "OPEN")) return { state: "none" };
    return { pr: j.number, sha: j.headRefOid, state: aggregateChecks(j.statusCheckRollup ?? []) };
  } catch { return { state: "none" }; }
}

/** Parses GitHub's pull reviews response, retaining the latest review from a bot account. */
export function parseBotReview(json: string): { login: string; sha: string; at: string } | undefined {
  try {
    const rows = JSON.parse(json) as { user?: { type?: string; login?: string }; commit_id?: string; submitted_at?: string }[];
    return rows.filter((r) => r.user?.type === "Bot" && r.user.login && r.commit_id && r.submitted_at)
      .sort((a, b) => Date.parse(b.submitted_at!) - Date.parse(a.submitted_at!))
      .map((r) => ({ login: r.user!.login!, sha: r.commit_id!, at: r.submitted_at! }))[0];
  } catch { return undefined; }
}

/** The branch's PR and CI state; no `gh`, or a real "no PR"/"not open" answer, reads as `{state:"none"}` — never an
 *  error. `failed: true` means the lookup itself could not be trusted (non-zero exit without gh's own "no pull
 *  requests found", a timeout, or output that doesn't even parse as JSON) — distinct from gh genuinely answering
 *  "no PR": the caller must leave its previous cache entry untouched rather than read this as real news or drop it.
 *  `reviewsFailed: true` (the PR lookup itself was fine) means the caller should keep the previous `bot` rather
 *  than clear it, since nothing was actually learned about reviews this round. */
function prStatus(repo: string, branch: string): { pr?: number; sha?: string; state: CiState; bot?: CiEntry["bot"]; failed?: boolean; reviewsFailed?: boolean } {
  const r = gh(repo, ["pr", "view", branch, "--json", "number,state,headRefOid,statusCheckRollup"]);
  if (r.status !== 0) return /no pull requests found/i.test(r.stderr ?? "") ? { state: "none" } : { state: "none", failed: true };
  try { JSON.parse(r.stdout); } catch { return { state: "none", failed: true }; } // garbage stdout despite exit 0
  const parsed = parsePrStatus(r.stdout);
  if (!parsed.pr) return parsed;
  const reviews = gh(repo, ["api", `repos/{owner}/{repo}/pulls/${parsed.pr}/reviews`]);
  if (reviews.status !== 0) return { ...parsed, reviewsFailed: true };
  try { JSON.parse(reviews.stdout); } catch { return { ...parsed, reviewsFailed: true }; }
  return { ...parsed, bot: parseBotReview(reviews.stdout) };
}

// `orq ci -w ws2` and the board's detached collector for ws1 can run at the same time; both do a
// read-modify-write of the single shared ci.json, so a short-lived exclusive lock around just that
// read-merge-write (never around the `gh`/network calls above it) keeps it atomic. A stale lock
// (holder died mid-write) is detected via lock.ts's `alive()` and cleared rather than waited on forever.
function withCacheLock<T>(fn: () => T): T {
  const dir = join(stateDir(), "board"), lf = join(dir, "ci.lock");
  mkdirSync(dir, { recursive: true });
  for (;;) {
    try { writeFileSync(lf, String(process.pid), { flag: "wx" }); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (!alive(Number(readFileSync(lf, "utf8").trim() || "0"))) { rmSync(lf, { force: true }); continue; } }
      catch { continue; } // lock file vanished mid-check: retry the exclusive create
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { rmSync(lf, { force: true }); }
}

function notifyDesktop(issue: string, repo: string, state: CiState): void {
  const title = state === "passed" ? "CI passed" : "CI failed";
  spawnSync("herdr", ["notification", "show", title, "--body", `${issue} ${repo}`], { stdio: "ignore" });
}

/**
 * This workspace's current CI entries, merged into the cache (other workspaces' entries untouched). On
 * a genuine transition to passed or failed: a herdr desktop notification, and on failed one line to
 * the owning conductor — gated by `${state}:${sha}` in `notified` so a repeat collection of the same
 * head commit doesn't re-notify, but a still-red new commit does.
 * The `prev` read, notify decision and `notified` mark all happen inside `withCacheLock` alongside the
 * save, so a concurrent collector of the same workspace can't both decide to notify from the same
 * stale `prev` and have one overwrite the other's mark. The notifications themselves fire after the
 * lock is released, so they never hold up another collector's read-modify-write.
 * A non-herdr owner has no pane herdr-notify can reach, so the line goes through `hooks.notice`
 * (console.log by default) instead. `hooks` also lets tests swap in no-op notifiers.
 * Every transition treated as news (passed included) is also persisted to the durable inbox (src/inbox.ts),
 * inside the same lock and before `saveCache` writes the `notified`/`seq` marks: a crash between the two repeats
 * a no-op write and never loses the event. If persisting throws, the mark is left as it was, so the next
 * collection retries it; the transport notification below still fires either way.
 * A `prStatus()` lookup that couldn't be trusted (gh error, timeout, unparsable output — `failed: true`, distinct
 * from a real "no PR" answer) leaves that issue's cache entry exactly as it was: no notify, no dropped entry, no
 * seq bump. A reviews lookup that failed on its own keeps the previously known bot review instead of clearing it.
 */
export function collectCi(ws: string, hooks: { desktop?: typeof notifyDesktop; owner?: (pane: string, line: string, inboxId?: string) => void; notice?: (line: string) => void } = {}): CiEntry[] {
  // Detached: collectCi() must never block on a conductor stuck in a dialog (herdr-notify waits up to 30 min).
  const desktop = hooks.desktop ?? notifyDesktop,
    toOwner = hooks.owner ?? ((pane: string, line: string, inboxId?: string) => notify(pane, line, undefined, inboxId)),
    notice = hooks.notice ?? ((l: string) => console.log(l));
  const now = Date.now(), worktrees = listWorktrees(ws), pattern = issuePattern(ws);
  const found = claimedIssues(ws, worktrees, pattern).flatMap(({ id, owner, kind, recordedOwner }) =>
    issueBranches(ws, id, worktrees, pattern).map(({ repo, branch }) => ({ id, owner, kind, recordedOwner, repo, branch, ...prStatus(join(ws, repo), branch) })));

  const toNotify: { owner: string; kind: string; id: string; repo: string; state: CiState; sha: string; bot?: NonNullable<CiEntry["bot"]>; eventId?: string }[] = [];
  const mine: CiEntry[] = withCacheLock(() => {
    const cache = loadCache(), mine: CiEntry[] = [];
    for (const { id, owner, kind, recordedOwner, repo, branch, pr, sha, state, bot, failed, reviewsFailed } of found) {
      const prev = cache.find((e) => e.ws === ws && e.issue === id && e.repo === repo && e.branch === branch);
      // The PR lookup itself couldn't be trusted this round (gh error, timeout, garbage output): leave the entry
      // exactly as it was rather than read this as a transition, or — with no previous entry — drop nothing.
      if (failed) { if (prev) mine.push(prev); continue; }
      if (pr === undefined) continue; // a real "no PR" / "not open" answer: the entry drops, as before
      // The PR lookup succeeded but the reviews call didn't: keep whatever bot review was last known instead of
      // losing it, since nothing was actually learned about reviews this round.
      const effectiveBot = reviewsFailed ? prev?.bot : bot;
      let notified = prev?.notified, notifiedBot = prev?.notifiedBot, seq = prev?.seq ?? 0;
      const mark = sha ? `${state}:${sha}` : undefined;
      if (prev && (state === "passed" || state === "failed") && mark && notified !== mark && sha) {
        const nextSeq = seq + 1, line = ciLine(id, repo, state, sha);
        let eid: string | undefined;
        try {
          // Addressed to the recorded owner even if it's not alive right now (claimedIssues()'s `recordedOwner`):
          // an offline conductor must still find this with `orq inbox` when it comes back.
          eid = persistCiEvent({ kind: "ci", owner: recordedOwner, ws, issue: id, repo, branch, ...(pr !== undefined ? { pr } : {}), sha,
            status: state, title: `${id} ${repo}`, loud: state === "failed", line, seq: nextSeq }).id;
          seq = nextSeq; notified = mark;
        } catch (e) { console.error(`orq: could not persist the CI inbox event for ${id} ${repo}: ${(e as Error).message}`); }
        toNotify.push({ owner, kind, id, repo, state, sha, eventId: eid });
      }
      if (!prev && mark) notified = mark; // first sighting: known, not news
      const botMark = effectiveBot && sha === effectiveBot.sha ? `${effectiveBot.login}:${sha}` : undefined;
      if (prev && effectiveBot && botMark && notifiedBot !== botMark) {
        const nextSeq = seq + 1, line = `[ORQ CI] ${id} ${repo} review by ${effectiveBot.login} (${effectiveBot.sha.slice(0, 7)})`;
        let eid: string | undefined;
        try {
          eid = persistCiEvent({ kind: "review", owner: recordedOwner, ws, issue: id, repo, branch, ...(pr !== undefined ? { pr } : {}), sha: effectiveBot.sha,
            status: effectiveBot.login, title: `${id} ${repo}`, loud: false, line, seq: nextSeq }).id;
          seq = nextSeq; notifiedBot = botMark;
        } catch (e) { console.error(`orq: could not persist the review inbox event for ${id} ${repo}: ${(e as Error).message}`); }
        toNotify.push({ owner, kind, id, repo, state, sha: effectiveBot.sha, bot: effectiveBot, eventId: eid });
      }
      if (!prev && botMark) notifiedBot = botMark;
      mine.push({ ws, issue: id, repo, branch, ...(pr !== undefined ? { pr } : {}), ...(sha ? { sha } : {}), ...(effectiveBot ? { bot: effectiveBot } : {}), state,
        ...(notified ? { notified } : {}), ...(notifiedBot ? { notifiedBot } : {}), ...(seq ? { seq } : {}), at: now });
    }
    saveCache([...cache.filter((e) => e.ws !== ws), ...mine]);
    return mine;
  });

  for (const { owner, kind, id, repo, state, sha, bot, eventId } of toNotify) {
    if (bot) {
      if (owner) {
        const line = `[ORQ CI] ${id} ${repo} review by ${bot.login} (${sha.slice(0, 7)})`;
        if (kind === "herdr") toOwner(owner, line, eventId); else notice(line);
      }
      continue;
    }
    // A failure the owner is told about already pops up (src/notice.ts signals it loudly): no second popup.
    if (!(state === "failed" && owner && kind === "herdr")) desktop(id, repo, state);
    if (state === "failed" && owner) {
      const line = ciLine(id, repo, state, sha);
      if (kind === "herdr") toOwner(owner, line, eventId); else notice(line);
    }
  }
  markCollected(ws, now);
  return mine;
}
