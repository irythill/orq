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

/** A parsed JSON value is only usable as a `{ file: hash }` record when it's a plain object — `null`, a number, a
 *  string or an array parse fine as JSON but would throw (or silently miss) on property access otherwise. */
function isStringRecord(v: unknown): v is Record<string, string> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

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

/** A stable digest over a JSON-ish value's own keys, so insertion order never affects the hash. */
function digest(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]));
    return v;
  };
  return createHash("sha256").update(JSON.stringify(sorted(value))).digest("hex");
}

/** npm writes `node_modules/.package-lock.json` as its own record of what got installed; its `packages` (or, on a
 *  v1 lockfile, `dependencies`) matches the project lockfile's when they're in sync. Reads either file. */
function npmPackagesDigest(path: string): string | undefined {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const body = data.packages ?? data.dependencies;
    return body ? digest(body) : undefined;
  } catch { return undefined; }
}

/** pnpm mirrors the project's pnpm-lock.yaml into `node_modules/.pnpm/lock.yaml`; byte-identical when in sync. */
function pnpmLockDigest(path: string): string | undefined {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return undefined; }
}

/** `name@range` → resolved version, parsed out of a classic yarn.lock well enough to compare against
 *  `.yarn-integrity`'s `lockfileEntries` (same key shape, same value shape). */
function yarnLockVersions(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const block of content.split(/\n(?=\S)/)) {
    const nl = block.indexOf("\n");
    const header = (nl < 0 ? block : block.slice(0, nl)).trimEnd();
    if (!header || header.startsWith("#") || !header.endsWith(":")) continue;
    const version = block.match(/\n\s+version\s+"?([^"\n]+)"?/)?.[1];
    if (!version) continue;
    for (const key of header.slice(0, -1).split(",")) out[key.trim().replace(/^"|"$/g, "")] = version;
  }
  return out;
}

function yarnIntegrityVersions(path: string): Record<string, string> | undefined {
  try {
    const entries = (JSON.parse(readFileSync(path, "utf8")) as { lockfileEntries?: Record<string, string> }).lockfileEntries;
    return entries && Object.keys(entries).length ? entries : undefined;
  } catch { return undefined; }
}

/** Best-effort comparison against the package manager's own install metadata inside the linked node_modules, used
 *  only when there is no orq-deps marker yet (an install from before this check existed). true/false when there is
 *  something comparable; undefined when neither side has usable metadata — not a pass, the caller must refuse. */
function fallbackMatches(file: string, worktree: string, nodeModules: string): boolean | undefined {
  if (file === "package-lock.json") {
    const installed = npmPackagesDigest(join(nodeModules, ".package-lock.json"));
    const current = npmPackagesDigest(join(worktree, file));
    return installed === undefined || current === undefined ? undefined : installed === current;
  }
  if (file === "pnpm-lock.yaml") {
    const installed = pnpmLockDigest(join(nodeModules, ".pnpm", "lock.yaml"));
    const current = pnpmLockDigest(join(worktree, file));
    return installed === undefined || current === undefined ? undefined : installed === current;
  }
  if (file === "yarn.lock") {
    const installed = yarnIntegrityVersions(join(nodeModules, ".yarn-integrity"));
    if (!installed) return undefined;
    let lock: string;
    try { lock = readFileSync(join(worktree, file), "utf8"); } catch { return undefined; }
    return digest(installed) === digest(yarnLockVersions(lock));
  }
  return undefined; // bun keeps no separate install-state file to fall back on
}

export interface DepsMismatch { file: string; message: string }

function refuse(file: string, worktree: string, mainRepo: string, drifted: boolean): DepsMismatch {
  const message = drifted
    ? m(
      `${file} in ${worktree} doesn't match what's installed in ${mainRepo} (its linked node_modules): the worktree ` +
        `would silently run with the wrong dependencies. Fix: \`orq deps -r ${mainRepo} -b <base> -w ${worktree}\` to ` +
        `refresh the main checkout and the link, or re-run with --deps-mismatch install to give this worktree its own ` +
        `install, or --deps-mismatch ignore to dispatch anyway.`,
      `${file} em ${worktree} não bate com o que está instalado em ${mainRepo} (seu node_modules linkado): a worktree ` +
        `rodaria com dependências erradas sem avisar. Correção: \`orq deps -r ${mainRepo} -b <base> -w ${worktree}\` ` +
        `para atualizar o checkout principal e o link, ou repita com --deps-mismatch install para instalar só nesta ` +
        `worktree, ou --deps-mismatch ignore para rodar mesmo assim.`,
    )
    : m(
      `can't verify ${file} in ${worktree} against what's installed in ${mainRepo} (its linked node_modules): no ` +
        `orq-deps marker there, and no usable package-manager install metadata to fall back on either. Fix: \`orq ` +
        `deps -r ${mainRepo} -b <base> -w ${worktree}\` to relink and record a marker, or re-run with ` +
        `--deps-mismatch install to give this worktree its own install, or --deps-mismatch ignore to dispatch anyway.`,
      `não dá para verificar ${file} em ${worktree} contra o que está instalado em ${mainRepo} (seu node_modules ` +
        `linkado): não há marcador do orq deps lá, nem metadados de instalação do gerenciador de pacotes utilizáveis. ` +
        `Correção: \`orq deps -r ${mainRepo} -b <base> -w ${worktree}\` para relinkar e gravar um marcador, ou repita ` +
        `com --deps-mismatch install para instalar só nesta worktree, ou --deps-mismatch ignore para rodar mesmo assim.`,
    );
  return { file, message };
}

/** Compares `worktree`'s own lockfile(s) against what's actually installed in the node_modules they link to.
 *  undefined (nothing to flag) only when: node_modules is missing, is a real install (not a link), or the worktree
 *  has no lockfile of its own. With an orq-deps marker, compares against it directly; without one (an install from
 *  before this check existed), falls back to the package manager's own install metadata — and refuses, rather than
 *  passing silently, when neither the marker nor that metadata gives anything to compare against. */
export function depsMismatch(worktree: string): DepsMismatch | undefined {
  const wtNm = join(worktree, "node_modules");
  let st; try { st = lstatSync(wtNm); } catch { return undefined; }
  if (!st.isSymbolicLink()) return undefined;
  let real: string;
  try { real = realpathSync(wtNm); } catch { return undefined; }
  const current = lockHashes(worktree);
  if (!Object.keys(current).length) return undefined;
  const mainRepo = basename(real) === "node_modules" ? real.slice(0, -"/node_modules".length) : real;

  const markerPath = join(real, MARKER);
  if (existsSync(markerPath)) {
    let installed: Record<string, string> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
      if (isStringRecord(parsed)) installed = parsed;
    } catch { /* unreadable or malformed marker: every file below is then flagged */ }
    for (const [file, hash] of Object.entries(current)) if (installed[file] !== hash) return refuse(file, worktree, mainRepo, true);
    return undefined;
  }

  for (const file of Object.keys(current)) {
    const matches = fallbackMatches(file, worktree, real);
    if (matches !== true) return refuse(file, worktree, mainRepo, matches === false);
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
