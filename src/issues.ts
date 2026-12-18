/** Builds the read-only issue and front view from issue run files and an existing board snapshot. */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Snapshot } from "./commands/board.js";
import { nameOf } from "./commands/claim.js";
import { reviewApproved } from "./rounds.js";

export interface IssueFront {
  worktree: string; branch?: string; head: string; pr?: number; ciState?: string;
  rounds?: number; max?: number; level?: string;
  verify?: { result: "pass" | "fail"; at?: string };
  review?: { verdict: "approved" | "changes"; agent: string; at?: string };
  unreviewed: boolean; answer?: string;
}
export interface IssueView {
  id: string; name: string; workspace: string; owner?: string; githubRepo?: string;
  plan: { title: string; fronts: { name: string; done: boolean }[]; pendingDecisions: string[] };
  fronts: IssueFront[]; ended?: boolean; age?: number;
}

const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const branchOf = (worktree: string): string | undefined => {
  const gitPath = join(worktree, ".git"), marker = read(gitPath).trim();
  const gitDir = marker.startsWith("gitdir: ") ? resolve(worktree, marker.slice(8)) : gitPath;
  return /^ref: refs\/heads\/(.+)$/.exec(read(join(gitDir, "HEAD")))?.[1];
};
/** Returns an owner/repo slug only when the local repository's origin is a github.com remote. */
const githubRepoOf = (workspace: string, repoName?: string): string | undefined => {
  if (!repoName || repoName === "." || repoName.includes("..") || repoName.startsWith("/") || repoName.includes("\\")) return undefined;
  const repoDir = join(workspace, repoName), marker = read(join(repoDir, ".git")).trim();
  const gitDir = marker.startsWith("gitdir: ") ? resolve(repoDir, marker.slice(8)) : join(repoDir, ".git");
  const config = read(join(gitDir, "config"));
  let inOrigin = false, remote = "";
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[remote\s+"([^"]+)"\]\s*$/i.exec(line);
    if (section) { inOrigin = section[1] === "origin"; continue; }
    if (inOrigin) remote = /^\s*url\s*=\s*(\S+)\s*$/i.exec(line)?.[1] ?? remote;
  }
  const match = /(?:github\.com[:/])([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(remote);
  return match?.[1];
};
const runAt = (dir: string, name: string): number => {
  const done = read(join(dir, name.replace(/\.out\.md$/, ".done")));
  const at = Date.parse(/\bat=(\S+)/.exec(done)?.[1] ?? "");
  if (Number.isFinite(at)) return at;
  try { return statSync(join(dir, name)).mtimeMs; } catch { return 0; }
};

/** Combines files in each issue folder with the plan, review heads, ownership and round metrics already read by board. */
export function assembleIssues(workspaces: string[], board: Snapshot, now = Date.now()): IssueView[] {
  const out: IssueView[] = [];
  for (const workspace of workspaces) {
    let ids: string[];
    try { ids = readdirSync(join(workspace, ".orquestra"), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort(); }
    catch { continue; }
    for (const id of ids) {
      const dir = join(workspace, ".orquestra", id);
      let names: string[];
      try { names = readdirSync(dir); } catch { continue; }
      const plan = board.plans.find((p) => p.workspace === workspace && p.name === id)?.plan;
      const claim = read(join(dir, "owner"));
      const ownerToken = /(?:^|\s)pane=(\S+)/.exec(claim)?.[1];
      const ownerMatches = board.conductors.filter((c) => c.issues.includes(id));
      const owner = ownerToken ? board.conductors.find((c) => c.id === ownerToken) : ownerMatches.length === 1 ? ownerMatches[0] : undefined;
      const ownerName = ownerToken && (owner?.name || nameOf(claim) || ownerToken);
      const ciIssue = board.ci.entries.find((e) => e.ws === workspace && e.issue === id);
      const githubRepo = githubRepoOf(workspace, ciIssue?.repo);
      const metrics = owner?.rounds?.[id] ?? board.issueRounds?.find((r) => r.workspace === workspace && r.name === id)?.rounds;
      const answerNames = names.filter((name) => /^[\w.-]+\.out\.md$/.test(name)).sort((a, b) => runAt(dir, b) - runAt(dir, a));
      const verifies = names.filter((name) => name.endsWith(".job.json")).flatMap((name) => {
        try {
          const job = JSON.parse(read(join(dir, name))) as { cmd?: string; wt?: string };
          if (job.cmd !== "verify") return [];
          const prefix = join(dir, name.slice(0, -".job.json".length)), done = read(`${prefix}.done`);
          if (!/\bstatus=(?:ok|fail)\b/.test(done)) return [];
          const at = /\bat=(\S+)/.exec(done)?.[1];
          return [{ wt: job.wt, result: /\bstatus=ok\b/.test(done) ? "pass" as const : "fail" as const, at, order: Date.parse(at ?? "") || (() => { try { return statSync(`${prefix}.done`).mtimeMs; } catch { return 0; } })() }];
        } catch { return []; }
      }).sort((a, b) => b.order - a.order);
      const fronts: IssueFront[] = [];
      const boardFronts = board.fronts.filter((f) => f.workspace === workspace && f.name === id);
      for (const front of boardFronts) {
        const verify = verifies.find((v) => v.wt === front.worktree) ?? (verifies.length === 1 ? verifies[0] : undefined);
        const frontAnswers = answerNames.filter((name) => {
          try { const job = JSON.parse(read(join(dir, name.replace(/\.out\.md$/, ".job.json"))) as string) as { repo?: string; dir?: string; wt?: string }; return (job.repo ?? job.dir ?? job.wt) === front.worktree; }
          catch { return false; }
        });
        const answer = frontAnswers[0] ?? (boardFronts.length === 1 ? answerNames[0] : undefined);
        const reviewFiles = names.filter((n) => /^review.*\.out\.md$/.test(n) && read(join(dir, n)).trim() && (() => {
          try { const j = JSON.parse(read(join(dir, n.replace(/\.out\.md$/, ".job.json")))) as { repo?: string; dir?: string }; return (j.repo ?? j.dir) === front.worktree; }
          catch { return false; }
        })());
        const latestReview = reviewFiles.map((name) => ({ name, at: runAt(dir, name), body: read(join(dir, name)) }))
          .sort((a, b) => b.at - a.at)[0];
        const pick = latestReview ? read(join(dir, latestReview.name.replace(/\.out\.md$/, ".pick"))) : "";
        const agent = /(?:^|\s)-a\s+(\S+)/.exec(pick)?.[1] ?? "?";
        const ci = board.ci.entries.find((e) => e.ws === workspace && e.issue === id && e.branch);
        const latestBody = latestReview?.body ?? "";
        const reviewDone = latestReview ? read(join(dir, latestReview.name.replace(/\.out\.md$/, ".done"))) : "";
        const branch = branchOf(front.worktree) ?? ci?.branch;
        fronts.push({ worktree: front.worktree, head: front.head, ...(branch ? { branch } : {}), ...(ci?.pr !== undefined ? { pr: ci.pr, ciState: ci.state } : {}),
          ...(metrics ? { rounds: metrics.rounds, max: metrics.max, level: metrics.level } : {}),
          ...(verify ? { verify: { result: verify.result, ...(verify.at ? { at: verify.at } : {}) } } : {}),
          ...(latestReview ? { review: { verdict: /\bstatus=ok\b/.test(reviewDone) && reviewApproved(latestBody) ? "approved" : "changes", agent, at: new Date(latestReview.at).toISOString() } } : {}),
          unreviewed: front.unreviewed, ...(answer ? { answer } : {}) });
      }
      const lastActivity = Math.max(0, ...names.map((n) => { try { return statSync(join(dir, n)).mtimeMs; } catch { return 0; } }));
      const ended = !owner?.alive && !board.agents.some((a) => a.issue === id && (a.state === "running" || a.state === "idle"));
      out.push({ id, name: id, workspace, ...(ownerName ? { owner: ownerName } : {}), ...(githubRepo ? { githubRepo } : {}),
        plan: { title: plan?.title ?? "", fronts: (plan?.fronts ?? []).map(({ name, done }) => ({ name, done })), pendingDecisions: (plan?.decisions ?? []).filter((d) => d.pending).map((d) => d.text) },
        fronts, ...(ended ? { ended: true } : {}), age: Math.max(0, now - lastActivity) });
    }
  }
  return out;
}

/** Resolves only a listed output file with a safe basename inside the selected issue directory. */
export function answerFile(workspaces: string[], id: string, file: string): string | undefined {
  if (!id || /[\\/]|\.\./.test(id) || !/^[\w.-]+$/.test(id) || !file || /[\\/]|\.\./.test(file) || !/^[\w.-]+\.out\.md$/.test(file)) return undefined;
  for (const workspace of workspaces) {
    const dir = join(workspace, ".orquestra", id);
    try {
      const names = readdirSync(dir), prefix = file.slice(0, -".out.md".length);
      if (!names.includes(file) || !names.includes(`${prefix}.job.json`)) continue;
      const base = realpathSync(dir), path = realpathSync(join(dir, file));
      if (path.startsWith(base + sep)) return path;
    } catch { /* not in this workspace */ }
  }
  return undefined;
}

export const ANSWER_MAX_BYTES = 256 * 1024;
