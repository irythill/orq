import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { writeAtomic } from "./fsutil.js";

/** Add trust entries for explicitly owned workspace/worktree paths to an account's Claude config. */
export function seedClaudeTrust(configDir: string, paths: string[], warn: (message: string) => void = console.warn): void {
  if (!paths.length) return;
  const file = resolve(configDir, ".claude.json");
  let config: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object");
      config = parsed as Record<string, unknown>;
    } catch (error) { warn(`orq: leaving invalid Claude config untouched at ${file}: ${(error as Error).message}`); return; }
  }
  if (config.projects !== undefined && (!config.projects || typeof config.projects !== "object" || Array.isArray(config.projects))) {
    warn(`orq: leaving Claude config untouched at ${file}: "projects" is not an object`); return;
  }
  const projects = (config.projects ?? {}) as Record<string, unknown>;
  for (const path of paths) {
    const key = resolve(path);
    const project = projects[key] && typeof projects[key] === "object" && !Array.isArray(projects[key])
      ? projects[key] as Record<string, unknown> : {};
    projects[key] = { ...project, hasTrustDialogAccepted: true };
  }
  config.projects = projects;
  writeAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
}

/** Keep screen trust limited to an exact registered workspace or a worktree under its managed directory. */
export function ownedClaudePaths(workspace: string | undefined, repo: string): string[] {
  const root = workspace && resolve(workspace), target = resolve(repo);
  if (!root) return [];
  if (target === root) return [root];
  const managed = `${root}${sep}.worktrees${sep}`;
  return target.startsWith(managed) ? [root, target] : [root];
}

/** Whether an interactive follow-up must start fresh because its transcript belongs to another Claude account. */
export function freshScreenResume(screen: boolean, sourceAccount: string | undefined, targetAccount: string): boolean {
  return screen && Boolean(sourceAccount && sourceAccount !== targetAccount);
}
