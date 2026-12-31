// orq gc — find issue worktrees whose branch is already safe to remove, and issue folders idle long enough to archive.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "../spawn.js";
import { getPath, loadConfig } from "../config.js";
import { gcCandidates, removeEvent } from "../inbox.js";
import { issueFromName, issuePattern, issuesWithLiveAgent } from "../issue.js";
import { alive } from "../lock.js";
import { type Ev, readLog } from "../notice.js";
import { killedRc } from "../process.js";
import { stateDir } from "../paths.js";
import { ARCHIVE_DIR, buildArchiveSummary, findArchivedIssue } from "../stats.js";
import { describe, stopWorktreeProcesses, worktreeProcesses } from "../worktree-processes.js";
import { canTakeOver } from "./claim.js";
import { endedAgentRetained, endedRun } from "./board.js";

export const USAGE = `orq gc [-w <workspace>] [--yes] [--days N] [--json]   remove merged issue worktrees, stale agent state and idle issue folders
orq gc --restore <ID> [-w <workspace>]   unpack .orquestra/.archive/<ID>.tar.gz back into .orquestra/<ID> and drop the archive`;
type Row = { repo: string; worktree: string; branch: string; verdict: "KEEP" | "REMOVABLE" | "STALE"; reason: string; path: string };
type ArchiveRow = { issue: string; verdict: "KEEP" | "ARCHIVABLE" | "NOT AN ISSUE"; reason: string };
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
// Paths as git prints them can differ from ours (macOS /var → /private/var, Windows C:/ vs C:\): compare real paths.
// A path that does not exist (yet) is resolved through its deepest existing ancestor, so both sides get the same prefix.
const real = (p: string): string => {
  const abs = resolve(p);
  try { return realpathSync.native(abs); } catch { /* missing: resolve the parent */ }
  const up = dirname(abs);
  return up === abs ? abs : join(real(up), basename(abs));
};
const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p); // NTFS is case-insensitive
const inside = (dir: string, p: string) => { const r = relative(fold(dir), fold(p)); return !!r && !r.startsWith("..") && !isAbsolute(r); };
// ORQ_GH may be a .js file (tests: a fake gh that also runs on Windows).
const gh = (cwd: string, args: string[]) => {
  const bin = process.env.ORQ_GH || "gh";
  return bin.endsWith(".js") ? spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8" })
    : spawnSync(bin, args, { cwd, encoding: "utf8" });
};
const output = (cwd: string, ...args: string[]) => { const r = git(cwd, ...args); return r.status === 0 ? r.stdout.trim() : undefined; };

/** Per-agent registry rows eligible for removal, with the ended state and age the board shows for them (a run with no
 *  status and a dead pid takes its real end from endedRun, as on the board). */
function staleAgentStates(ws: string, hours: number, now: number): { file: string; unit: string; state: string; ageHours: number }[] {
  const dir = join(stateDir(), "agents"), out: { file: string; unit: string; state: string; ageHours: number }[] = [];
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { /* no runs yet */ }
  const runs: [string, Record<string, unknown>][] = [], starts = new Map<string, number[]>();
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>, prefix = String(s.prefix ?? "");
      if (!inside(real(ws), real(prefix))) continue;
      runs.push([f, s]);
      starts.set(prefix, [...(starts.get(prefix) ?? []), Date.parse(String(s.at))]);
    } catch { /* unreadable state: leave it */ }
  }
  let notices: Ev[] | undefined;
  for (const [f, s] of runs) {
    const prefix = String(s.prefix ?? ""), at = Date.parse(String(s.at)), parsedEnd = s.end ? Date.parse(String(s.end)) : Number.NaN;
    let end: number | undefined = Number.isFinite(parsedEnd) ? parsedEnd : undefined;
    let state: string;
    if (s.status === "ok" || s.status === "fail" || s.status === "killed") state = s.status === "ok" && killedRc(Number(s.rc)) ? "killed" : s.status;
    else if (alive(Number(s.pid))) continue;
    else {
      state = "died";
      const ended = endedRun(prefix, at, Math.min(...(starts.get(prefix) ?? []).filter((t) => t > at)), true, notices ??= readLog());
      if (ended) { state = ended.status; end = ended.end; }
    }
    if (!Number.isFinite(at) || endedAgentRetained(at, end, now, hours)) continue;
    out.push({ file: join(dir, f), unit: f.slice(0, -5), state, ageHours: Math.floor((now - (end ?? at)) / 3_600_000) });
  }
  return out;
}

/** The newest mtime among a folder's files, recursively; 0 for an empty or unreadable one. */
function latestMtime(dir: string): number {
  let latest = 0;
  let entries: { name: string; isDirectory(): boolean }[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = join(dir, e.name);
    try {
      latest = Math.max(latest, statSync(p).mtimeMs);
      if (e.isDirectory()) latest = Math.max(latest, latestMtime(p));
    } catch { /* race: entry disappeared */ }
  }
  return latest;
}

/** Runs the first `tar` on PATH inside `.orquestra/` on `.archive/<issue>.tar.gz`. Paths stay relative, with forward
 *  slashes: GNU tar (Git Bash) reads the `E:` of an absolute Windows path as a remote host. */
const issueTar = (orq: string, mode: "-czf" | "-tzf" | "-xzf", issue: string, ...members: string[]) =>
  spawnSync("tar", [mode, `${ARCHIVE_DIR}/${issue}.tar.gz`, ...members], { cwd: orq, encoding: "utf8" });

/** Archives `.orquestra/<issue>/` to `.archive/<issue>.tar.gz` + `.json` (collectRuns/secondReviewerStats's view of it,
 *  frozen before the folder goes away) and removes the folder; on any failure the folder is left untouched. */
function archiveIssue(ws: string, issue: string, maxRounds: number): boolean {
  const orq = join(ws, ".orquestra"), archiveDir = join(orq, ARCHIVE_DIR);
  const tar = join(archiveDir, `${issue}.tar.gz`), summary = join(archiveDir, `${issue}.json`);
  try {
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(summary, JSON.stringify(buildArchiveSummary(ws, issue, maxRounds)));
    const pack = issueTar(orq, "-czf", issue, issue);
    if (pack.status !== 0) throw new Error(pack.stderr || `tar exit ${pack.status}`);
    const verify = issueTar(orq, "-tzf", issue);
    if (verify.status !== 0 || !verify.stdout.trim()) throw new Error(verify.stderr || "tar listing is empty");
    rmSync(join(orq, issue), { recursive: true, force: true });
    return true;
  } catch {
    rmSync(tar, { force: true }); rmSync(summary, { force: true });
    return false;
  }
}

/** --restore <ID>: unpacks the tarball back into .orquestra/ and drops the archive files (a plain
 *  `tar -xzf .orquestra/.archive/<ID>.tar.gz -C .orquestra` works the same way; the summary is then just unused). */
function restoreIssue(ws: string, rawId: string): number {
  const orq = join(ws, ".orquestra"), archiveDir = join(orq, ARCHIVE_DIR);
  const issue = findArchivedIssue(ws, rawId), tar = issue && join(archiveDir, `${issue}.tar.gz`);
  if (!issue || !tar || !existsSync(tar)) { console.error(`no archive found for ${rawId}`); return 1; }
  if (existsSync(join(orq, issue))) { console.error(`${issue} already exists; remove it before restoring`); return 1; }
  const r = issueTar(orq, "-xzf", issue);
  if (r.status !== 0) { console.error(`restore failed: ${(r.stderr || "").trim()}`); return 1; }
  rmSync(tar, { force: true }); rmSync(join(archiveDir, `${issue}.json`), { force: true });
  console.log(`restored ${issue} to ${join(orq, issue)}`);
  return 0;
}

export async function gc(argv: string[], clock: () => number = Date.now): Promise<number> {
  let ws = process.cwd(), yes = false, json = false, days: number | undefined, restore: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-w" && argv[i + 1]) ws = resolve(argv[++i]);
    else if (argv[i] === "--yes") yes = true;
    else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--days" && argv[i + 1] && /^\d+$/.test(argv[i + 1])) days = Number(argv[++i]);
    else if (argv[i] === "--restore" && argv[i + 1]) restore = argv[++i];
    else { console.error(USAGE); return 2; }
  }
  if (restore) return restoreIssue(ws, restore);
  const { cfg } = loadConfig(ws), rows: Row[] = [], issuePat = issuePattern(ws);
  let ghUnavailable = false, fetchWarned = false;
  const root = join(ws, ".worktrees");
  const orq = join(ws, ".orquestra");
  const liveAgents = issuesWithLiveAgent();
  const issues = existsSync(orq) ? readdirSync(orq).filter((x) => !x.startsWith(".")) : [];
  const issuesWithWorktree = new Set<string>();
  for (const repoName of readdirSync(ws, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const repo = join(ws, repoName);
    if (!existsSync(join(repo, ".git"))) continue;
    const listings = output(repo, "worktree", "list", "--porcelain");
    if (listings === undefined) continue;
    const worktrees = listings.split(/\n\n/).map((block) => Object.fromEntries(block.split("\n").map((line) => {
      const i = line.indexOf(" "); return [i < 0 ? line : line.slice(0, i), i < 0 ? "" : line.slice(i + 1)];
    })) as Record<string, string>);
    const main = real(worktrees[0]?.worktree ?? repo);
    const conf = (cfg.repos as Record<string, { prod_ref?: string }> | undefined)?.[repoName];
    const head = output(repo, "symbolic-ref", "refs/remotes/origin/HEAD")?.replace("refs/remotes/", "");
    const prod = conf?.prod_ref || head || "origin/main";
    const fetchRef = prod.replace(/^origin\//, "");
    if (git(repo, "fetch", "origin", fetchRef).status !== 0 && !fetchWarned) {
      console.error("WARNING: git fetch failed; using local refs"); fetchWarned = true;
    }
    const prodTree = output(repo, "rev-parse", `${prod}^{tree}`);
    for (const wt of worktrees) {
      const path = real(wt.worktree ?? "");
      if (!wt.worktree || path === main || !inside(real(root), path)) continue;
      const branch = wt.branch?.replace(/^refs\/heads\//, "") ?? "";
      if (!branch) continue;
      // The branch carries the ID in lowercase (abc-123, maybe with a prefix or -suffix); .orquestra/ keeps it as written (ABC-123).
      const id = issueFromName(branch, issuePat);
      const issue = id && issues.find((d) => d.toLowerCase() === id.toLowerCase());
      if (id) issuesWithWorktree.add(id.toLowerCase());
      const status = output(path, "status", "--porcelain");
      const unpushed = output(repo, "rev-list", branch, "--not", "--remotes");
      let reason = "", verdict: Row["verdict"] = "REMOVABLE";
      if (status) { verdict = "KEEP"; reason = "uncommitted changes"; }
      const ownerFile = issue && join(ws, ".orquestra", issue, "owner");
      if (verdict !== "KEEP" && ownerFile && existsSync(ownerFile) && !canTakeOver(ws, readFileSync(ownerFile, "utf8"))) {
        verdict = "KEEP"; reason = "issue has a live owner";
      }
      // A child agent of the issue whose state says running and whose pid is alive (the board's rule).
      if (verdict !== "KEEP" && issue && liveAgents.has(issue)) { verdict = "KEEP"; reason = "child agent may still be running"; }
      let merged = false;
      if (verdict !== "KEEP") {
        // Merged counts only if the PR's head is the local head: a commit made after the merge must not be lost.
        const pr = gh(repo, ["pr", "list", "--head", branch, "--state", "merged", "--json", "number,headRefOid", "--limit", "1"]);
        const local = output(repo, "rev-parse", branch);
        if (pr.status === 0) {
          try { const p = JSON.parse(pr.stdout)[0]; merged = !!p && (!p.headRefOid || p.headRefOid === local); } catch { ghUnavailable = true; }
        } else ghUnavailable = true;
      }
      const inBase = verdict !== "KEEP" && !!prodTree && output(repo, "merge-tree", "--write-tree", prod, branch) === prodTree;
      if (verdict !== "KEEP" && unpushed && !merged && !inBase) { verdict = "KEEP"; reason = "commits not contained in remote refs"; }
      else if (verdict !== "KEEP" && (merged || inBase)) { verdict = "REMOVABLE"; reason = merged ? "PR merged" : "content is in base"; }
      else if (verdict !== "KEEP") {
        const prs = gh(repo, ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state", "--limit", "20"]);
        let list: { number: number; state: string }[] = [], lookupFailed = prs.status !== 0;
        if (!lookupFailed) { try { list = JSON.parse(prs.stdout); } catch { lookupFailed = true; } }
        if (lookupFailed) ghUnavailable = true;
        const open = list.find((p) => p.state === "OPEN");
        if (open) { verdict = "KEEP"; reason = `PR open (#${open.number})`; }
        else {
          const closed = list.find((p) => p.state === "CLOSED"), done = list.find((p) => p.state === "MERGED");
          const commit = output(repo, "log", "-1", "--format=%ct", branch);
          const age = commit === undefined ? undefined : Math.floor((clock() - Number(commit) * 1000) / 86400_000);
          const last = age === undefined ? "" : `; last commit ${age} day(s) ago`;
          const pr = lookupFailed ? "PR lookup failed"
            : done ? `PR merged (#${done.number}) but later commits are not in base`
            : closed ? `PR closed without merge (#${closed.number})` : "no PR";
          verdict = "STALE"; reason = pr + last;
        }
      }
      rows.push({ repo: repoName, worktree: basename(path), branch, verdict, reason, path });
    }
  }
  if (ghUnavailable) console.error("NOTE: gh unavailable or failed; PR signals were skipped");
  let failed = false;
  for (const row of rows.filter((r) => r.verdict === "REMOVABLE")) {
    const pids = yes ? stopWorktreeProcesses(row.path) : worktreeProcesses(row.path).map(describe);
    if (pids.length) row.reason += `; ${yes ? "stopped processes" : "processes to stop"}: ${pids.join(", ")}`;
    if (!yes) continue;
    const removed = git(join(ws, row.repo), "worktree", "remove", row.path);
    if (removed.status !== 0) { failed = true; row.reason += `; ${"worktree removal failed"}`; continue; }
    if (git(join(ws, row.repo), "branch", "-D", row.branch).status !== 0) { failed = true; row.reason += `; ${"branch deletion failed"}`; }
    git(join(ws, row.repo), "worktree", "prune");
  }
  const configuredHours = Number(getPath(cfg, "ui.board_retention_hours") ?? 24);
  const retentionHours = days === undefined ? (Number.isFinite(configuredHours) && configuredHours > 0 ? configuredHours : 24) : days * 24;
  const stale = staleAgentStates(ws, retentionHours, clock());
  if (yes && stale.length) {
    for (const row of stale) rmSync(row.file, { force: true });
    const cpuFile = join(stateDir(), "board", "cpu.json");
    try {
      const cpu = JSON.parse(readFileSync(cpuFile, "utf8")) as Record<string, unknown>;
      for (const row of stale) delete cpu[row.unit];
      writeFileSync(cpuFile, JSON.stringify(cpu));
    } catch { /* no valid CPU baseline file */ }
  }

  const retentionDays = Number(getPath(cfg, "gc.retention_days") ?? 60), maxRounds = Number(getPath(cfg, "policy.max_rounds") ?? 2);
  const archiveRows: ArchiveRow[] = [];
  const dirs = existsSync(orq) ? readdirSync(orq, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== ARCHIVE_DIR) : [];
  for (const d of dirs) {
    const name = d.name, id = issueFromName(name, issuePat);
    if (!id || id.toLowerCase() !== name.toLowerCase()) {
      archiveRows.push({ issue: name, verdict: "NOT AN ISSUE", reason: "not an issue, left alone" });
      continue;
    }
    const dir = join(orq, name), ownerFile = join(dir, "owner");
    if (existsSync(ownerFile) && !canTakeOver(ws, readFileSync(ownerFile, "utf8"))) {
      archiveRows.push({ issue: name, verdict: "KEEP", reason: "issue has a live owner" });
    } else if (issuesWithWorktree.has(name.toLowerCase())) {
      archiveRows.push({ issue: name, verdict: "KEEP", reason: "issue has a worktree" });
    } else if (liveAgents.has(name)) {
      archiveRows.push({ issue: name, verdict: "KEEP", reason: "child agent may still be running" });
    } else {
      const age = Math.floor((clock() - latestMtime(dir)) / 86400_000);
      archiveRows.push(age < retentionDays
        ? { issue: name, verdict: "KEEP", reason: `activity ${age} day(s) ago` }
        : { issue: name, verdict: "ARCHIVABLE", reason: `no activity in ${age} day(s) (retention ${retentionDays})` });
    }
  }
  let archiveFailed = false;
  if (yes) for (const row of archiveRows.filter((r) => r.verdict === "ARCHIVABLE")) {
    if (archiveIssue(ws, row.issue, maxRounds)) row.reason += `; ${"archived"}`;
    else { archiveFailed = true; row.reason += `; ${"archiving failed; kept"}`; }
  }

  // Durable inbox events (src/inbox.ts): acked or superseded, and older than the same retention as issue folders.
  // removeEvent() removes the event file before its markers, and only removes the markers once that succeeded —
  // on a real failure (Windows: a reader still has the file open) it reports the event as not removed rather than
  // claiming success.
  const inboxEvents = gcCandidates(ws, clock() - retentionDays * 86400_000);
  const removedInboxIds = new Set<string>();
  if (yes) for (const e of inboxEvents) if (removeEvent(e.id)) removedInboxIds.add(e.id);

  const agentStates = stale.map(({ unit, state, ageHours }) => ({ unit, state, ageHours, removed: yes }));
  const inboxRows = inboxEvents.map(({ id, kind, issue, at }) => ({ id, kind, issue, at, removed: removedInboxIds.has(id) }));
  if (json) console.log(JSON.stringify({ worktrees: rows, archive: archiveRows, agentStates, inboxEvents: inboxRows }));
  else {
    const table = [["REPO", "WORKTREE", "BRANCH", "VERDICT", "REASON"], ...rows.map((r) => [r.repo, r.worktree, r.branch, r.verdict, r.reason])];
    const w = table[0].map((_, i) => Math.max(...table.map((t) => t[i].length)));
    console.log(table.map((t) => t.map((c, i) => i < t.length - 1 ? c.padEnd(w[i]) : c).join("  ")).join("\n"));
    if (archiveRows.length) {
      console.log("\n" + "Issue folders");
      const at = [["ISSUE", "VERDICT", "REASON"], ...archiveRows.map((r) => [r.issue, r.verdict, r.reason])];
      const aw = at[0].map((_, i) => Math.max(...at.map((t) => t[i].length)));
      console.log(at.map((t) => t.map((c, i) => i < t.length - 1 ? c.padEnd(aw[i]) : c).join("  ")).join("\n"));
    }
  }
  if (stale.length && !json) {
    console.log(`\n${"Agent state"}`);
    for (const row of stale) console.log(`${yes ? "REMOVED" : "STALE"}  ${row.unit}  ${row.state}  ${row.ageHours}h`);
    if (!yes) console.log(`--yes removes these registry rows (retention ${retentionHours}h)`);
  }
  if (inboxEvents.length && !json) {
    console.log(`\n${"Inbox events"}`);
    for (const e of inboxEvents) {
      const label = removedInboxIds.has(e.id) ? "REMOVED" : yes ? "REMOVE FAILED" : "ACKED/SUPERSEDED";
      console.log(`${label}  ${e.id}  ${e.kind}${e.issue ? `  issue=${e.issue}` : ""}`);
    }
    if (!yes) console.log(`--yes removes these (retention ${retentionDays}d)`);
  }
  return failed || archiveFailed ? 1 : 0;
}
