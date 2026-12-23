/** Detect direct child repositories and maintain the repository table in a workspace map. */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { detectByConfig } from "./testrun.js";

export interface WorkspaceRepo {
  folder: string;
  stack: string;
  base: string;
  lint: string;
  typecheck: string;
  test: string;
}

const git = (dir: string, ...args: string[]): string => {
  try { return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
};

const scripts = (dir: string): Record<string, string> => {
  try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts ?? {}; }
  catch { return {}; }
};

const stack = (dir: string): string => {
  if (existsSync(join(dir, "package.json"))) return existsSync(join(dir, "tsconfig.json")) ? "Node/TypeScript" : "Node.js";
  if (existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "requirements.txt"))) return "Python";
  if (existsSync(join(dir, "go.mod"))) return "Go";
  if (existsSync(join(dir, "Cargo.toml"))) return "Rust";
  return "—";
};

/** Scan direct child folders for Git repositories and infer their setup commands. */
export function detectWorkspaceRepos(workspace: string): WorkspaceRepo[] {
  return readdirSync(workspace, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const dir = join(workspace, entry.name);
    // --show-prefix is empty only at the top level; comparing paths breaks on Windows short names (RUNNER~1).
    if (!git(dir, "rev-parse", "--is-inside-work-tree") || git(dir, "rev-parse", "--show-prefix") !== "") return [];
    const branch = git(dir, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, "") ||
      git(dir, "branch", "--show-current") || "—";
    const packageScripts = scripts(dir);
    return [{ folder: entry.name, stack: stack(dir), base: branch,
      lint: packageScripts.lint || "—", typecheck: packageScripts.typecheck || "—",
      test: packageScripts.test || detectByConfig(dir) || "—" }];
  });
}

/** Render a repository row, escaping Markdown table separators in script names. */
export function repoRow(repo: WorkspaceRepo): string {
  const cell = (value: string) => value.replace(/\|/g, "\\|");
  return `| \`${cell(repo.folder)}\` | — | ${cell(repo.stack)} | \`${cell(repo.folder)}\` | \`${cell(repo.base)}\` | ${cell(repo.lint)}, ${cell(repo.typecheck)}, ${cell(repo.test)} | — |`;
}

/** Run `edit` on LF text and give the result back in the input's line endings (Windows checkouts use CRLF). */
const withLf = (text: string, edit: (lf: string) => string): string => {
  const crlf = text.includes("\r\n"), out = edit(crlf ? text.replace(/\r\n/g, "\n") : text);
  return crlf ? out.replace(/\n/g, "\r\n") : out;
};

/** Append detected repos absent from ORQ.md's repository table without changing existing content. */
export function appendMissingRepos(contents: string, repos: WorkspaceRepo[]): { contents: string; added: string[] } {
  let added: string[] = [];
  const out = withLf(contents, (lf) => { const r = appendLf(lf, repos); added = r.added; return r.contents; });
  return { contents: added.length ? out : contents, added };
}

/** Like {@link appendMissingRepos}, but when a legacy file has no repository table at all, adds a new
 *  "## Repositories" section with one instead of leaving the detected repos out. */
export function appendRepoSection(contents: string, repos: WorkspaceRepo[]): { contents: string; added: string[] } {
  if (!repos.length) return { contents, added: [] };
  const withTable = appendMissingRepos(contents, repos);
  if (withTable.added.length || /^\| Folder \| What it is \| Stack \/ PM \| Group \| Base \| Verification \| Checklist \|\s*$/m.test(contents)) {
    return withTable;
  }
  const out = withLf(contents, (lf) => {
    const sep = lf.endsWith("\n") ? "" : "\n";
    return `${lf}${sep}\n## Repositories\n\n${TABLE_HEAD}\n${repos.map(repoRow).join("\n")}\n`;
  });
  return { contents: out, added: repos.map((r) => r.folder) };
}

function appendLf(contents: string, repos: WorkspaceRepo[]): { contents: string; added: string[] } {
  const header = /^\| Folder \| What it is \| Stack \/ PM \| Group \| Base \| Verification \| Checklist \|\s*$/m;
  const match = header.exec(contents);
  if (!match) return { contents, added: [] };
  const start = match.index + match[0].length;
  const end = contents.indexOf("\n\n", start);
  const tableEnd = end < 0 ? contents.length : end;
  const table = contents.slice(start, tableEnd);
  const existing = new Set([...table.matchAll(/^\|\s*([^|]+)\s*\|/gm)].map((m) => m[1].trim().replace(/^`|`$/g, "")));
  const missing = repos.filter((repo) => !existing.has(repo.folder));
  if (!missing.length) return { contents, added: [] };
  const rows = missing.map(repoRow).join("\n");
  return { contents: `${contents.slice(0, tableEnd)}\n${rows}${contents.slice(tableEnd)}`, added: missing.map((r) => r.folder) };
}

/** Fill generated workspace-only fields for the built-in file tracker. */
export function fillWorkspaceTemplate(template: string, workspace: string, name: string, repos: WorkspaceRepo[]): string {
  return withLf(template, (lf) => fillLf(lf, workspace, name, repos));
}

export const TABLE_HEAD = "| Folder | What it is | Stack / PM | Group | Base | Verification | Checklist |\n|---|---|---|---|---|---|---|";

function fillLf(template: string, workspace: string, name: string, repos: WorkspaceRepo[]): string {
  let contents = template.split("{{WORKSPACE}}").join(workspace).split("{{NAME}}").join(name);
  if (repos.length) contents = contents.replace(TABLE_HEAD, `${TABLE_HEAD}\n${repos.map(repoRow).join("\n")}`);
  return contents;
}
