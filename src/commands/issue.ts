// orq issue — a tracker: issues live as plain files in the workspace itself, no MCP, no account, no network.
//   <workspace>/.orquestra/<ID>/issue.md   frontmatter (id, title, state, parent?, relates?, created) + description +
//                                           acceptance criteria; only `state` changes after creation.
//   <workspace>/.orquestra/<ID>/log.md     append-only: one "## <iso> — <author>" entry per comment or state change.
// This implements the same verbs the /issue playbook already uses through a tracker's MCP (docs/trackers.md), so a
// workspace whose ORQ.md Tracker section says "file" runs the whole flow with no tracker at all.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getPath, loadConfig } from "../config.js";
import { writeAtomic } from "../fsutil.js";
import { m } from "../i18n.js";
import { acquire, release } from "../lock.js";
import { conductorIdentity } from "./claim.js";

export const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"];

export const USAGE = `orq issue new [-w <workspace>] [--parent <ID>] [--description <text|-|@file>] [--acceptance <text|-|@file>] <title>
orq issue show [-w <workspace>] <ID>                 read the issue and its log
orq issue comment [-w <workspace>] <ID> <text|-|@file>
orq issue state [-w <workspace>] <ID> <state>        ${STATES.join(" | ")}
orq issue list [-w <workspace>] [--state <state>]
orq issue relate [-w <workspace>] <ID> <other-ID>    a file tracker: no MCP, no account (see docs/trackers.md)`;

interface Issue { id: string; title: string; state: string; parent?: string; relates?: string[]; created: string; description: string; acceptance: string }

const issueDir = (ws: string, id: string) => join(ws, ".orquestra", id);
const issueFile = (ws: string, id: string) => join(issueDir(ws, id), "issue.md");
const logFile = (ws: string, id: string) => join(issueDir(ws, id), "log.md");
const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "_");
const lockName = (ws: string) => `issue-new-${sanitize(resolve(ws))}`;
const issueLockName = (ws: string, id: string) => `issue-${sanitize(resolve(ws))}-${sanitize(id)}`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const usageErr = () => { console.error(USAGE); return 2; };
const unknownIssue = (id: string) => { console.error(m(`unknown issue: ${id}`, `issue desconhecida: ${id}`)); return 1; };

// A safe single path segment: no "/", no leading dot (so no ".." either) — an ID (or the configured prefix) can
// never climb out of .orquestra when joined into a path.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const validId = (s: string) => ID_RE.test(s) && !s.includes("..");
const invalidId = (id: string) => { console.error(m(`invalid issue id: ${id}`, `id de issue inválido: ${id}`)); return 2; };

function serialize(issue: Issue): string {
  const front = [`id: ${issue.id}`, `title: ${issue.title}`, `state: ${issue.state}`];
  if (issue.parent) front.push(`parent: ${issue.parent}`);
  if (issue.relates?.length) front.push(`relates: [${issue.relates.join(", ")}]`);
  front.push(`created: ${issue.created}`);
  return `---\n${front.join("\n")}\n---\n\n## Description\n${issue.description}\n\n## Acceptance criteria\n${issue.acceptance}\n`;
}

function parse(text: string): Issue {
  const m2 = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m2) throw new Error("malformed issue.md: missing frontmatter");
  const front: Record<string, string> = {};
  for (const line of m2[1].split("\n")) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) front[kv[1]] = kv[2].trim();
  }
  for (const key of ["id", "title", "state", "created"]) if (!front[key]) throw new Error(`malformed issue.md: missing ${key}`);
  const relates = front.relates ? front.relates.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const body = m2[2];
  const description = /## Description\n([\s\S]*?)(?=\n## Acceptance criteria\n|$)/.exec(body)?.[1]?.trim() ?? "";
  const acceptance = /## Acceptance criteria\n([\s\S]*)$/.exec(body)?.[1]?.trim() ?? "";
  return { id: front.id, title: front.title, state: front.state, parent: front.parent || undefined, relates, created: front.created, description, acceptance };
}

/** Flag value, stdin (value "-") or a file (value "@<path>"); undefined when the flag wasn't given. */
function resolveText(v: string | undefined): string {
  if (v === undefined) return "";
  if (v === "-") return readFileSync(0, "utf8").trim();
  if (v.startsWith("@")) return readFileSync(v.slice(1), "utf8").trim();
  return v;
}

/** A true append (one write(), no read-modify-write) so two conductors commenting at once never lose an entry. */
function appendLog(ws: string, id: string, text: string): void {
  const { me, name } = conductorIdentity();
  const entry = `## ${new Date().toISOString()} — ${name || me}\n${text}\n\n`;
  appendFileSync(logFile(ws, id), entry, "utf8");
}

/** Next sequential `<prefix>-<n>` id: the highest existing one in `.orquestra`, plus one. */
function nextId(ws: string, prefix: string): string {
  const O = join(ws, ".orquestra");
  let max = 0;
  if (existsSync(O)) {
    const re = new RegExp(`^${escapeRe(prefix)}-(\\d+)$`, "i");
    for (const d of readdirSync(O)) { const hit = re.exec(d); if (hit) max = Math.max(max, Number(hit[1])); }
  }
  return `${prefix}-${max + 1}`;
}

async function newIssue(ws: string, args: string[]): Promise<number> {
  let parent: string | undefined, description: string | undefined, acceptance: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--parent") parent = args[++i];
    else if (a === "--description") description = args[++i];
    else if (a === "--acceptance") acceptance = args[++i];
    else if (!a.startsWith("-")) pos.push(a);
    else return usageErr();
  }
  // A newline in the title would inject frontmatter lines (e.g. a fake "state: Done"): single line only.
  const title = pos.join(" ").replace(/\r\n|\r|\n/g, " ").trim();
  if (!title) return usageErr();
  if (parent !== undefined && !validId(parent)) return invalidId(parent);
  const prefix = (getPath(loadConfig(ws).cfg, "tracker.id_prefix") as string) || "LOCAL";
  if (!validId(prefix)) { console.error(m(`invalid tracker.id_prefix: ${prefix}`, `tracker.id_prefix inválido: ${prefix}`)); return 2; }
  mkdirSync(join(ws, ".orquestra"), { recursive: true });
  let id = "";
  await acquire(lockName(ws), process.pid, "issue new", 1, undefined, 50);
  try {
    id = nextId(ws, prefix);
    mkdirSync(issueDir(ws, id), { recursive: true });
    const issue: Issue = { id, title, state: "Backlog", parent, created: new Date().toISOString(),
      description: resolveText(description), acceptance: resolveText(acceptance) };
    writeAtomic(issueFile(ws, id), serialize(issue));
  } finally { release(lockName(ws), process.pid); }
  appendLog(ws, id, "created");
  console.log(id);
  return 0;
}

function show(ws: string, id: string): number {
  if (!validId(id)) return invalidId(id);
  const f = issueFile(ws, id);
  if (!existsSync(f)) return unknownIssue(id);
  console.log(readFileSync(f, "utf8").trimEnd());
  console.log(`\n## ${m("Log", "Histórico")}\n`);
  const lf = logFile(ws, id);
  console.log(existsSync(lf) ? readFileSync(lf, "utf8").trimEnd() : m("(no log entries yet)", "(sem entradas no histórico)"));
  return 0;
}

function comment(ws: string, id: string, text: string): number {
  if (!validId(id)) return invalidId(id);
  if (!existsSync(issueFile(ws, id))) return unknownIssue(id);
  const body = resolveText(text);
  if (!body) { console.error(m("empty comment", "comentário vazio")); return 2; }
  appendLog(ws, id, body);
  return 0;
}

async function setState(ws: string, id: string, raw: string): Promise<number> {
  if (!validId(id)) return invalidId(id);
  const f = issueFile(ws, id);
  if (!existsSync(f)) return unknownIssue(id);
  const next = STATES.find((s) => s.toLowerCase() === raw.toLowerCase());
  if (!next) { console.error(m(`invalid state: ${raw} (use ${STATES.join(", ")})`, `estado inválido: ${raw} (use ${STATES.join(", ")})`)); return 2; }
  await acquire(issueLockName(ws, id), process.pid, "issue state", 1, undefined, 50);
  try {
    const issue = parse(readFileSync(f, "utf8"));
    if (issue.state === next) { console.log(m(`${id} is already ${next}`, `${id} já está em ${next}`)); return 0; }
    const prev = issue.state;
    issue.state = next;
    writeAtomic(f, serialize(issue));
    appendLog(ws, id, `state: ${prev} → ${next}`);
    console.log(`${id}: ${prev} → ${next}`);
    return 0;
  } finally { release(issueLockName(ws, id), process.pid); }
}

function list(ws: string, stateFilter?: string): number {
  let canonical: string | undefined;
  if (stateFilter) {
    canonical = STATES.find((s) => s.toLowerCase() === stateFilter.toLowerCase());
    if (!canonical) { console.error(m(`invalid state: ${stateFilter} (use ${STATES.join(", ")})`, `estado inválido: ${stateFilter} (use ${STATES.join(", ")})`)); return 2; }
  }
  const O = join(ws, ".orquestra");
  const dirs = existsSync(O) ? readdirSync(O).filter((d) => existsSync(join(O, d, "issue.md"))).sort() : [];
  for (const d of dirs) {
    const issue = parse(readFileSync(join(O, d, "issue.md"), "utf8"));
    if (canonical && issue.state !== canonical) continue;
    console.log(`${issue.id}\t${issue.state}\t${issue.title}`);
  }
  return 0;
}

async function relate(ws: string, id: string, other: string): Promise<number> {
  if (!validId(id)) return invalidId(id);
  if (!validId(other)) return invalidId(other);
  const f = issueFile(ws, id);
  if (!existsSync(f)) return unknownIssue(id);
  // Lock both issues (when they differ) in a stable, sorted order: two concurrent `relate A B` / `relate B A`
  // calls would otherwise be able to acquire their two locks in opposite order and deadlock.
  const [first, second] = [id, other].sort();
  await acquire(issueLockName(ws, first), process.pid, "issue relate", 1, undefined, 50);
  try {
    if (second !== first) await acquire(issueLockName(ws, second), process.pid, "issue relate", 1, undefined, 50);
    try {
      const issue = parse(readFileSync(f, "utf8"));
      const relates = new Set(issue.relates ?? []);
      if (!relates.has(other)) {
        relates.add(other);
        issue.relates = [...relates];
        writeAtomic(f, serialize(issue));
        appendLog(ws, id, `relates: + ${other}`);
      }
      const of2 = issueFile(ws, other);
      if (existsSync(of2)) {
        const issue2 = parse(readFileSync(of2, "utf8"));
        const relates2 = new Set(issue2.relates ?? []);
        if (!relates2.has(id)) {
          relates2.add(id);
          issue2.relates = [...relates2];
          writeAtomic(of2, serialize(issue2));
          appendLog(ws, other, `relates: + ${id}`);
        }
      }
      console.log(`${id} <-> ${other}`);
      return 0;
    } finally { if (second !== first) release(issueLockName(ws, second), process.pid); }
  } finally { release(issueLockName(ws, first), process.pid); }
}

export async function issue(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  let ws = process.cwd();
  const args: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "-w") ws = rest[++i];
    else args.push(rest[i]);
  }
  ws = resolve(ws);
  switch (sub) {
    case "new": return newIssue(ws, args);
    case "show": return args[0] && args.length === 1 ? show(ws, args[0]) : usageErr();
    case "comment": return args.length === 2 ? comment(ws, args[0], args[1]) : usageErr();
    case "state": return args.length === 2 ? setState(ws, args[0], args[1]) : usageErr();
    case "list": {
      let stateFilter: string | undefined;
      for (let i = 0; i < args.length; i++) if (args[i] === "--state") stateFilter = args[++i]; else return usageErr();
      return list(ws, stateFilter);
    }
    case "relate": return args.length === 2 ? relate(ws, args[0], args[1]) : usageErr();
    default: return usageErr();
  }
}
