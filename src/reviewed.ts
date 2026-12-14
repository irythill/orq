import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { hasVerdict, reviewApproved } from "./rounds.js";

/** The latest reviewed and approved commits in a front's recorded history. */
export interface ReviewHeads { lastReviewed?: string; lastApproved?: string }

const read = (file: string) => readFileSync(file, "utf8");

/** The commit pinned for a review run, if its refs are available. */
export function readReviewHead(prefix: string): string | undefined {
  try { return /^head=([0-9a-f]{40}|[0-9a-f]{64})(?=\s|$)/i.exec(read(`${prefix}.refs`))?.[1].toLowerCase(); }
  catch { return undefined; }
}

/** Read one front's history, keyed by real worktree path. A detached review job belongs to its source repo. */
export function collectReviews(dir: string): Map<string, ReviewHeads> {
  type Review = { head: string; at: number };
  const worktrees = new Map<string, { reviewed?: Review; approved?: Review }>();
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch { return new Map(); }
  for (const name of names) {
    if (!name.endsWith(".job.json")) continue;
    const prefix = join(dir, name.slice(0, -".job.json".length));
    try {
      const job = JSON.parse(read(`${prefix}.job.json`)) as { repo?: string; dir?: string; ro?: boolean; cmd?: string; wt?: string };
      const path = job.cmd === "verify" ? job.wt : job.cmd ? undefined : job.repo || job.dir;
      if (!path) continue;
      const worktree = realpathSync(path);
      const record = worktrees.get(worktree) ?? {};
      worktrees.set(worktree, record);
      if (job.cmd || job.ro === false || !/^review/i.test(name)) continue;
      const done = read(`${prefix}.done`);
      if (!/^status=ok(?:\s|$)/.test(done)) continue;
      const head = readReviewHead(prefix);
      if (!head) continue;
      const answer = read(`${prefix}.out.md`);
      const completedAt = Date.parse(/\bat=(\S+)/.exec(done)?.[1] ?? "");
      const at = Number.isNaN(completedAt) ? statSync(`${prefix}.done`).mtimeMs : completedAt;
      if (!hasVerdict(answer) || done !== read(`${prefix}.done`)) continue;
      if (!record.reviewed || at >= record.reviewed.at) record.reviewed = { head, at };
      if ((!record.approved || at >= record.approved.at) && reviewApproved(answer)) record.approved = { head, at };
    } catch { /* incomplete run or a removed worktree */ }
  }
  return new Map([...worktrees].map(([path, { reviewed, approved }]) => [path, { lastReviewed: reviewed?.head, lastApproved: approved?.head }]));
}
