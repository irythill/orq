/** Detect direct child repositories and maintain the repository table in a workspace map. */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { detect as detectTestRunner } from "./testrun.js";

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
    const packageScripts = scripts(dir), runner = detectTestRunner(dir);
    return [{ folder: entry.name, stack: stack(dir), base: branch,
      lint: packageScripts.lint || "—", typecheck: packageScripts.typecheck || "—",
      test: packageScripts.test || runner.preset || "—" }];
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

function fillLf(template: string, workspace: string, name: string, repos: WorkspaceRepo[]): string {
  let contents = template.split("{{WORKSPACE}}").join(workspace).split("{{NAME}}").join(name);
  contents = contents.replace("| `{{repo}}` | {{description}} | {{stack}} | `{{group}}` | `dev` | `{{lint}}`, `{{typecheck}}`, `{{test}}` | {{what every implementer must remember in this repo, or —}} |", "");
  const tableHead = "| Folder | What it is | Stack / PM | Group | Base | Verification | Checklist |\n|---|---|---|---|---|---|---|";
  if (repos.length) contents = contents.replace(tableHead, `${tableHead}\n${repos.map(repoRow).join("\n")}`);
  contents = contents.replace("- **Tracker:** {{name and workspace or account, or \"none\" for the file tracker}}", "- **Tracker:** none")
    .replace("- **MCP:** {{MCP server name, or `orq issue` for the file tracker — no MCP, no account; see docs/trackers.md}}", "- **MCP:** `orq issue` — no MCP, no account; see docs/trackers.md")
    .replace("- **Verb map:** see [tracker examples](https://github.com/irythill/orq/blob/main/docs/trackers.md) for the format (including the file tracker); map each verb used by the playbook.\n  | Playbook verb | MCP tool/call or file operation |\n  |---|---|\n  | read issue (including comments) | {{tool/call}} |\n  | comment | {{tool/call}} |\n  | set state | {{tool/call}} |\n  | create issue / sub-issue | {{tool/call}} |\n  | link / relate | {{tool/call, or — when unsupported/unneeded}} |", "- **Verb map:** `orq issue`\n  | Playbook verb | `orq issue` call |\n  |---|---|\n  | read issue (including comments) | `orq issue show <ID>` |\n  | comment | `orq issue comment <ID> \"<text>\"` |\n  | set state | `orq issue state <ID> \"<state>\"` |\n  | create issue / sub-issue | `orq issue new \"<title>\" [--parent <ID>]` |\n  | link / relate | `orq issue relate <ID> <other-ID>` |")
    .replace("- **States:** Backlog (ideas), Todo, In Progress, In Review and Done map to {{tracker state names or transition IDs}}.", "- **States:** Backlog (ideas), Todo, In Progress, In Review and Done map to the same names in the file tracker. New issues start in Backlog; move ready issues to Todo.")
    .replace("{{user}} → {{user_id}}", "—").replace("{{automatic, or required creator identity}}", "automatic")
    .replace("{{convention — e.g. 1 type + at least 1 area}}", "—").replace("{{workspace convention, or —}}", "—")
    .replace("- {{tracker-specific constraints; use `—` when none}}", "- —")
    .replace("{{who consumes whom; what changes first when a contract changes}}", "—");
  return contents;
}
