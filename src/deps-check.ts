// A write worktree's node_modules is usually a LINK into the main checkout (see orq deps). If the main checkout's
// install falls behind its own lockfile, or the worktree's lockfile was edited locally, the worktree silently runs
// with dependencies that don't match what its own lockfile asks for. This module lets `orq agent` catch that before
// dispatch, and `orq deps` record what it actually installed against.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { m } from "./i18n.js";

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"];
const MARKER = ".orq-deps-lock.json";

function lockHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of LOCKFILES) {
    const p = join(dir, f);
    if (existsSync(p)) out[f] = createHash("sha256").update(readFileSync(p)).digest("hex");
  }
  return out;
}

/** Which install command a directory's lockfile calls for; npm (package-lock.json or none) is the fallback. */
export function installer(dir: string): string[] {
  const has = (f: string) => existsSync(join(dir, f));
  if (has("bun.lock") || has("bun.lockb")) return ["bun", "install"];
  if (has("pnpm-lock.yaml")) return ["pnpm", "install"];
  if (has("yarn.lock")) return ["yarn", "install"];
  return ["npm", "install"];
}

/** Records, next to `repo`'s node_modules, the hash of the lockfile(s) it was just installed against. Called by
 *  `orq deps` right after an install or a link, so later `orq agent` dispatches can tell staleness from a real edit. */
export function recordDepsLock(repo: string): void {
  const nm = join(repo, "node_modules");
  if (!existsSync(nm)) return;
  writeFileSync(join(nm, MARKER), JSON.stringify(lockHashes(repo)));
}

export interface DepsMismatch { file: string; message: string }

/** Compares `worktree`'s own lockfile(s) against the marker `orq deps` left in the node_modules they link to.
 *  undefined (nothing to flag) when: node_modules is missing, is a real install (not a link), the worktree has no
 *  lockfile of its own, or there is no marker (installed before this check existed — nothing to compare against). */
export function depsMismatch(worktree: string): DepsMismatch | undefined {
  const wtNm = join(worktree, "node_modules");
  let st; try { st = lstatSync(wtNm); } catch { return undefined; }
  if (!st.isSymbolicLink()) return undefined;
  let real: string;
  try { real = realpathSync(wtNm); } catch { return undefined; }
  const markerPath = join(real, MARKER);
  if (!existsSync(markerPath)) return undefined;
  let installed: Record<string, string>;
  try { installed = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, string>; } catch { return undefined; }
  const current = lockHashes(worktree);
  if (!Object.keys(current).length) return undefined;
  const mainRepo = basename(real) === "node_modules" ? real.slice(0, -"/node_modules".length) : real;
  for (const [file, hash] of Object.entries(current)) {
    if (installed[file] === hash) continue;
    return {
      file,
      message: m(
        `${file} in ${worktree} doesn't match what's installed in ${mainRepo} (its linked node_modules): the worktree ` +
          `would silently run with the wrong dependencies. Fix: \`orq deps -r ${mainRepo} -b <base> -w ${worktree}\` to ` +
          `refresh the main checkout and the link, or re-run with --deps-mismatch install to give this worktree its own ` +
          `install, or --deps-mismatch ignore to dispatch anyway.`,
        `${file} em ${worktree} não bate com o que está instalado em ${mainRepo} (seu node_modules linkado): a worktree ` +
          `rodaria com dependências erradas sem avisar. Correção: \`orq deps -r ${mainRepo} -b <base> -w ${worktree}\` ` +
          `para atualizar o checkout principal e o link, ou repita com --deps-mismatch install para instalar só nesta ` +
          `worktree, ou --deps-mismatch ignore para rodar mesmo assim.`,
      ),
    };
  }
  return undefined;
}

/** Gives `worktree` its own install instead of the link, because its lockfile no longer matches what's installed in
 *  the main checkout. Never touches the main checkout. */
export function installLocalDeps(worktree: string): { cmd: string[]; status: number | null } {
  try { rmSync(join(worktree, "node_modules"), { force: true }); } catch { /* not a link, or already gone */ }
  const cmd = installer(worktree);
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: worktree, stdio: "ignore", shell: process.platform === "win32" });
  return { cmd, status: r.status };
}
