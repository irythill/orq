// What a fresh `npm i -g @irythill/orq` still needs, done by `orq setup` on any OS (install.sh is a Linux extra):
//   skills      orq's skills (skills/*/SKILL.md, shipped in the package) linked into each configured harness's own
//               documented skills folder (src/skill-support.ts) — a junction on Windows (no admin rights), a copy
//               if linking fails. A real folder, or a link to another live copy (a clone of the repo), is never
//               touched. A harness with no documented skill folder gets generated workflow instructions.
//   workspace   <folder>/.orquestra, .worktrees, ORQ.md map and entry points for issue, status and setup
//   environment what orq found: git, terminal host, memory cap, keyring, the shell's completion line
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPath, type Obj } from "./config.js";
import { writeAtomic } from "./fsutil.js";
import { m } from "./i18n.js";
import { backend } from "./keyring.js";
import { hasKernelCap } from "./process.js";
import { skillSupport } from "./skill-support.js";
import { detectHost } from "./terminal.js";
import { appendMissingRepos, appendRepoSection, detectWorkspaceRepos, fillWorkspaceTemplate } from "./setup-repos.js";

export const PKG = fileURLToPath(new URL("..", import.meta.url));
const SKILLS = join(PKG, "skills");

const real = (p: string) => { try { return realpathSync(p); } catch { return undefined; } };

/** Compare an orq-owned copied skill with its source, ignoring the copy marker. */
function sameSkillCopy(src: string, dst: string): boolean {
  const names = (dir: string) => readdirSync(dir).filter((name) => name !== ".orq-copy").sort();
  const a = names(src), b = names(dst);
  if (a.length !== b.length || a.some((name, i) => name !== b[i])) return false;
  return a.every((name) => {
    const left = join(src, name), right = join(dst, name), ls = lstatSync(left), rs = lstatSync(right);
    if (ls.isDirectory() && rs.isDirectory()) return sameSkillCopy(left, right);
    return ls.isFile() && rs.isFile() && readFileSync(left).equals(readFileSync(right));
  });
}

/** Harnesses to install skills for: every `[agents.*]` plus the conductor (default "claude", same as `orq
 *  instructions`'s fallback, for a config that hasn't set one yet). */
export function configuredHarnesses(cfg: Obj): string[] {
  const agents = new Set(Object.keys((cfg.agents ?? {}) as Obj));
  agents.add(String(getPath(cfg, "roles.conductor.agent") ?? "claude"));
  return [...agents];
}

/** Skill folders to install into, per configured harness: a documented root when supported, else none. */
export function skillRoots(agent: string): string[] {
  return skillSupport(agent).supported ? skillSupport(agent).roots() : [];
}

/** Link each of orq's skills into each root; one line per skill and root. */
export function installSkills(roots: string[]): string[] {
  const out: string[] = [];
  const skills = readdirSync(SKILLS).filter((s) => existsSync(join(SKILLS, s, "SKILL.md")));
  for (const root of roots) for (const s of skills) {
    const src = join(SKILLS, s), dst = join(root, s);
    let st;
    let staleCopy = false;
    try { st = lstatSync(dst); } catch { /* missing */ }
    if (st && !st.isSymbolicLink()) {
      if (existsSync(join(dst, ".orq-copy"))) {
        if (sameSkillCopy(src, dst)) { out.push(`  ok      ${dst}`); continue; }
        rmSync(dst, { recursive: true, force: true }); st = undefined; staleCopy = true;
      }
      else { out.push(`  ${m("skip", "pulei")}    ${dst} ${m("(a real folder, not a link: move it away to install)", "(uma pasta de verdade, não um link: tire-a do caminho para instalar)")}`); continue; }
    }
    if (st) {
      const to = real(dst);
      if (to === real(src)) { out.push(`  ok      ${dst}`); continue; }
      if (to && existsSync(join(to, "SKILL.md"))) { out.push(`  ${m("keep", "mantive")}  ${dst} → ${readlinkSync(dst)}`); continue; }
      rmSync(dst, { force: true });
    }
    mkdirSync(root, { recursive: true });
    try {
      symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
      out.push(m(`  ${staleCopy ? "refreshed" : "missing"} ${dst} → ${src}`, `  ${staleCopy ? "atualizado" : "faltava"} ${dst} → ${src}`));
    } catch {
      cpSync(src, dst, { recursive: true });
      writeAtomic(join(dst, ".orq-copy"), m("copied by orq setup; refreshed when the source changes\n", "copiado pelo orq setup; atualizado quando a origem muda\n"));
      out.push(m(`  ${staleCopy ? "refreshed" : "missing"} ${dst} — copied`, `  ${staleCopy ? "atualizado" : "faltava"} ${dst} — cópia criada`));
    }
  }
  return out;
}

/** Prepare the workspace map and generate entry points for the selected conductor harness. */
export function prepareWorkspace(dir: string, fmt: "claude" | "agents", name = basename(resolve(dir)), conductor = fmt === "claude" ? "claude" : "unknown"): string[] {
  const ws = resolve(dir), out: string[] = [];
  const map = join(ws, "ORQ.md"), legacy = join(ws, "CLAUDE.md");
  mkdirSync(ws, { recursive: true });
  const repos = detectWorkspaceRepos(ws);
  if (!existsSync(map)) {
    if (existsSync(legacy)) {
      const migrated = appendRepoSection(readFileSync(legacy, "utf8"), repos);
      writeAtomic(map, migrated.contents);
      out.push(m(`  created ${map} — migrated from ${legacy}${migrated.added.length ? `; added repos: ${migrated.added.join(", ")}` : ""}`,
        `  criado ${map} — migrado de ${legacy}${migrated.added.length ? `; repos adicionados: ${migrated.added.join(", ")}` : ""}`));
    } else {
      const t = fillWorkspaceTemplate(readFileSync(join(PKG, "templates", "workspace.CLAUDE.md"), "utf8"), ws, name, repos);
      writeAtomic(map, t);
      out.push(m(`  created ${map}${repos.length ? ` — detected ${repos.length} repos` : ""}`,
        `  criado ${map}${repos.length ? ` — detectei ${repos.length} repos` : ""}`));
    }
  } else {
    const current = readFileSync(map, "utf8"), result = appendMissingRepos(current, repos);
    if (result.added.length) writeAtomic(map, result.contents);
    out.push(m(`  ok      ${map} (kept${result.added.length ? `; added repos: ${result.added.join(", ")}` : ""})`,
      `  ok      ${map} (mantido${result.added.length ? `; repos adicionados: ${result.added.join(", ")}` : ""})`));
  }
  const format = fmt === "claude" ? "claude" : "agents";
  const r = spawnSync(process.execPath, [join(PKG, "dist", "cli.js"), "instructions", format, "-w", ws,
    "--conductor", conductor, "--name", name], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || `orq instructions ${format} failed`);
  if (r.stdout.trim()) out.push(...r.stdout.trimEnd().split(/\r?\n/));
  return out;
}

const SHELLS = ["bash", "zsh", "fish", "powershell"] as const;
export type Shell = typeof SHELLS[number];

/** The user's shell, from $SHELL (PowerShell on Windows without one). */
export function userShell(): Shell | undefined {
  const s = basename(process.env.SHELL ?? "").replace(/\.exe$/i, "");
  if (s === "pwsh") return "powershell";
  if ((SHELLS as readonly string[]).includes(s)) return s as Shell;
  return process.platform === "win32" ? "powershell" : undefined;
}

/** The line that turns completion on, per shell. */
export const completionLine = (s: Shell) => ({
  bash: `echo 'eval "$(orq completion bash)"' >> ~/.bashrc`,
  zsh: `echo 'eval "$(orq completion zsh)"' >> ~/.zshrc   # ${m("after compinit", "depois do compinit")}`,
  fish: "orq completion fish > ~/.config/fish/completions/orq.fish",
  powershell: "Add-Content $PROFILE 'orq completion powershell | Out-String | Invoke-Expression'",
}[s]);

/** What orq found on this machine, one line each (required things first). */
export function environment(cfg: Obj): string[] {
  const has = (c: string, a = ["--version"]) => spawnSync(c, a, { stdio: "ignore", timeout: 10_000 }).status === 0;
  const row = (k: string, v: string) => `  ${k.padEnd(10)} ${v}`;
  let host: string;
  try { host = detectHost(cfg); } catch (e) { host = (e as Error).message; }
  const mode = String(((cfg.machine ?? {}) as Obj).mem_enforce ?? "auto");
  const kb = backend(), sh = userShell();
  return [
    row("node", process.version),
    row("git", has("git") ? "ok" : m("MISSING — required (worktrees, diffs, tests): install git", "FALTANDO — obrigatório (worktrees, diffs, testes): instale o git")),
    row("terminal", `${host} ${m("(children: herdr tab, tmux window or background; machine.terminal)", "(filhos: aba do herdr, janela do tmux ou segundo plano; machine.terminal)")}`),
    row(m("memory", "memória"), mode === "off" ? "off" : mode === "watchdog" || !hasKernelCap()
      ? m("watchdog (samples the process tree; machine.mem_enforce)", "vigia (amostra a árvore de processos; machine.mem_enforce)")
      : m("kernel (systemd scope)", "kernel (scope do systemd)")),
    row("keyring", kb === "native" ? "ok" : kb === "cli" ? m("OS command (native module did not load)", "comando do SO (o módulo nativo não carregou)")
      : m("none — Antigravity/macOS Claude quota shows ?", "nenhum — a cota do Antigravity/Claude no macOS mostra ?")),
    row("shell", sh ? `${sh} — ${m("completion", "autocompletar")}: ${completionLine(sh)}` : m("unknown — orq completion bash|zsh|fish|powershell", "desconhecido — orq completion bash|zsh|fish|powershell")),
  ];
}
