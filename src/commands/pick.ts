// orq pick — agent, model, effort and account for a role, from [roles] (fixed or auto), the history, quota and blocks.
// Prints the runner arguments (e.g. `-a codex -m gpt-6-sol -e low -c work`); each pick is recorded in
// <state dir>/picks.jsonl (that feeds rotation). Exit 3 = no candidate: ask the user.
// Review accepts --count auto|1|2 (default 1); a requested second pick follows review policy and keeps the first pick if unavailable.
// `orq pick fix --same <file>`: the implementer's saved pick, effort one level up (no choice, nothing recorded).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isCommitBase, missingBinary } from "../agents.js";
import { DEFAULTS, loadConfig, merge, type Obj } from "../config.js";
import { m } from "../i18n.js";
import { acctKey, asArgs, coolingDown, escalate, parseQuota, modelFor, parseWindows, pick as choose, pickSecondReview, secondReview, type PickInput, type ReviewCount } from "../pick.js";
import { expand, stateDir } from "../paths.js";
import { collect, type Source } from "../quota.js";
import { PICK_ROLES, type PickRole, resolveRole, vendorOf } from "../roles.js";
import { encodeLevelSuggestion, finalTaskLevel, suggestTaskLevel, type LevelSuggestion } from "../classifier.js";
import { collectRuns, rows } from "../stats.js";
import { load as loadBlocks } from "./block.js";

export const USAGE = `orq pick <impl|fix|worker|review|opinion|watchdog> [--level simple|medium|heavy] [--classify <issue/plan file> [--plan <plan file>]] [--impl-vendor <v>|--impl-agent <a>]
         [--exclude-agent <a>]... [--review-agent <a>]... [-w <workspace>] [-d <worktree>] [--base <ref>] [--count auto|1|2] [--net] [--explain] [--no-record]
         (review --count defaults to 1)
orq pick fix --same <impl pick file>   same agent/model/account as the implementer, effort one level up`;

// The board refreshes this file; fresher than 10 min → no new quota requests.
const QCACHE = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "herdr-board.quota");

async function quotaText(cfg: Obj): Promise<string> {
  if (existsSync(QCACHE) && Date.now() - statSync(QCACHE).mtimeMs < 600_000) return readFileSync(QCACHE, "utf8");
  return (await collect((cfg.quota ?? {}) as Record<string, Source>)).join("\n");
}

/** Live children (no terminal status, no .done yet, runner still alive) across every workspace, by agent and
 *  account — from the global run-state files (<state dir>/agents/*.json; one per child, from any workspace). */
function liveChildren(): { agent: string; account?: string }[] {
  const dir = join(stateDir(), "agents");
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: { agent: string; account?: string }[] = [];
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
      const status = typeof s.status === "string" ? s.status : undefined;
      if (status === "ok" || status === "fail" || status === "killed") continue;
      const prefix = String(s.prefix ?? "");
      if (prefix && existsSync(`${prefix}.done`)) continue;
      const pid = Number(s.pid);
      if (!(pid > 0)) continue;
      try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") continue; }
      out.push({ agent: String(s.agent ?? ""), account: typeof s.account === "string" ? s.account : undefined });
    } catch { /* torn or foreign state file */ }
  }
  return out;
}

function liveCounts(children: { agent: string; account?: string }[]): { byAgent: Map<string, number>; byAccount: Map<string, number> } {
  const byAgent = new Map<string, number>(), byAccount = new Map<string, number>();
  for (const c of children) {
    byAgent.set(c.agent, (byAgent.get(c.agent) ?? 0) + 1);
    // Keyed by agent+account (acctKey): two agents can each have an account of the same name.
    if (c.account) { const k = acctKey(c.agent, c.account); byAccount.set(k, (byAccount.get(k) ?? 0) + 1); }
  }
  return { byAgent, byAccount };
}

/** Added plus deleted lines from the selected base, or undefined when git cannot measure the diff. */
export function diffLines(worktree: string, base: string | undefined): number | undefined {
  if (!base) return undefined;
  const git = (...args: string[]) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const remote = git("rev-parse", "--verify", `origin/${base}^{commit}`);
  const ref = remote.status === 0 ? `origin/${base}` : base;
  const r = git("diff", "--numstat", `${ref}...HEAD`);
  if (r.status !== 0) return undefined;
  return r.stdout.split(/\r?\n/).filter(Boolean).reduce((total, line) => {
    const [added, deleted] = line.split("\t");
    return total + (added === "-" ? 0 : Number(added) || 0) + (deleted === "-" ? 0 : Number(deleted) || 0);
  }, 0);
}

const reviewPolicyOf = (policy: Obj): Obj => merge((DEFAULTS.policy as Obj).review as Obj,
  typeof policy.review === "object" && policy.review !== null && !Array.isArray(policy.review) ? policy.review as Obj : {});

function explainCandidates(res: ReturnType<typeof choose>): void {
  for (const c of res.cands)
    console.error(`${c === res.best ? "→" : " "} ${res.mode === "fixed" ? "  fixed" : (c.score >= 0 ? "+" : "") + c.score.toFixed(3)}  `
      + `${c.agent.padEnd(12)} ${c.model.padEnd(24)} ${c.why}`);
  for (const n of res.notes) console.error(`  ${m("out", "fora")}: ${n}`);
}

export async function pick(argv: string[]): Promise<number> {
  const role = argv[0] as PickRole;
  if (!PICK_ROLES.includes(role)) { console.error(USAGE); return 2; }
  if (role === "fix" && argv[1] === "--same") {
    const f = argv[2];
    if (!f || argv.length > 3) { console.error(USAGE); return 2; }
    if (!existsSync(f)) { console.error(`orq pick: ${m("no such file: ", "arquivo não existe: ")}${f}`); return 2; }
    const prev = readFileSync(f, "utf8").trim();
    if (!/(^|\s)-a \S/.test(prev)) { console.error(`orq pick: ${m("not a pick: ", "não é um pick: ")}${f}`); return 2; }
    console.log(escalate(prev));
    return 0;
  }
  let level = "medium", explicitLevel = false, classifyFile: string | undefined, planFile: string | undefined;
  let implVendor: string | undefined, implAgent: string | undefined, ws: string | undefined, worktree = process.cwd();
  let explain = false, record = true, net = false, base: string | undefined;
  let count: ReviewCount = "1", countSet = false;
  const exclude = new Set<string>(), reviewAgents = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--level") { level = argv[++i]; explicitLevel = true; }
    else if (a === "--classify") classifyFile = argv[++i];
    else if (a === "--plan") planFile = argv[++i];
    else if (a === "--impl-vendor") implVendor = argv[++i];
    else if (a === "--impl-agent") implAgent = argv[++i];
    else if (a === "--exclude-agent") exclude.add(argv[++i]);
    else if (a === "--review-agent") reviewAgents.add(argv[++i]);
    else if (a === "-w") ws = expand(argv[++i]);
    else if (a === "-d") worktree = resolve(expand(argv[++i]));
    else if (a === "--base") base = argv[++i];
    else if (a === "--count") { count = argv[++i] as ReviewCount; countSet = true; }
    else if (a === "--explain") explain = true;
    else if (a === "--net") net = true;
    else if (a === "--no-record") record = false;
    else { console.error(USAGE); return 2; }
  }
  if (countSet && (!(["auto", "1", "2"] as string[]).includes(count) || role !== "review")) { console.error(USAGE); return 2; }
  if ((classifyFile !== undefined && !classifyFile) || (planFile !== undefined && !planFile) || (planFile && !classifyFile)) {
    console.error(USAGE); return 2;
  }
  const { cfg } = loadConfig(ws);
  if (process.env.ORQ_CONDUCTOR_AGENT) cfg._conductorAgent = process.env.ORQ_CONDUCTOR_AGENT;
  // "default" means orq conductor started without a specific account: which one that is can't be told, so
  // headroomFor falls back to its old per-agent behavior (every account of the conductor's agent).
  if (process.env.ORQ_CONDUCTOR_ACCOUNT && process.env.ORQ_CONDUCTOR_ACCOUNT !== "default")
    cfg._conductorAccount = process.env.ORQ_CONDUCTOR_ACCOUNT;
  let classification: LevelSuggestion | undefined;
  if (classifyFile) {
    try {
      const issueText = readFileSync(resolve(expand(classifyFile)), "utf8");
      const planText = planFile ? readFileSync(resolve(expand(planFile)), "utf8") : "";
      const result = await suggestTaskLevel(cfg, issueText, planText, worktree);
      classification = result.suggestion;
      if (result.warning) console.error(`orq pick: ${m("warning", "aviso")}: ${result.warning}; ${m("keeping", "mantendo")} --level ${level}`);
      level = finalTaskLevel(level, explicitLevel, classification);
      if (classification) console.error(`orq pick: ${m(`classifier suggests ${classification.level} — ${classification.reason}; pick uses ${level} (${classification.agent}/${classification.model})`,
        `classificador sugere ${classification.level} — ${classification.reason}; o pick usa ${level} (${classification.agent}/${classification.model})`)}`);
    } catch {
      console.error(`orq pick: ${m("warning", "aviso")}: ${m("classifier input unavailable; keeping the current level", "entrada do classificador indisponível; mantendo o nível atual")} (${level})`);
    }
  }
  const agents = (cfg.agents ?? {}) as Record<string, Obj>;
  if (implAgent && !implVendor) implVendor = vendorOf(implAgent, agents[implAgent]);
  // review/opinion with an auto pool of more than one declared agent: --impl-agent/--impl-vendor is required so the
  // reviewer can be filtered down (same implementer, same vendor) instead of silently picking whichever is first.
  // Fixed roles ([roles.x] agent = ... fallback = [...]) are already deterministic — no guard needed there.
  if ((role === "review" || role === "opinion") && !implAgent && !implVendor) {
    const r = resolveRole(cfg, role);
    // Eligible, not just declared: an agent that is excluded, blocked or has no model for this role/level can't be picked.
    const blocked = loadBlocks();
    const declared = r.mode === "auto"
      ? r.pool.filter((n) => agents[n] && !exclude.has(n) && !(n in blocked) && !missingBinary(cfg, n) && modelFor(agents[n], role, level)) : [];
    if (declared.length > 1) {
      console.error(`orq pick: ${m(`more than one agent eligible for ${role} (${declared.join(", ")}) before quota checks: pass --impl-agent or --impl-vendor`,
        `mais de um agente elegível para ${role} (${declared.join(", ")}) antes da checagem de quota: informe --impl-agent ou --impl-vendor`)}`);
      return 2;
    }
  }
  const w = ((cfg.policy ?? {}) as Obj);
  const runs = collectRuns((ws ?? cfg._workspace ?? process.cwd()) as string, Number(w.history_days ?? 30), Number(w.max_rounds ?? 2));
  const stats = rows(runs, cfg);
  const cooling = role === "review" ? coolingDown(runs, Number(w.review_fail_streak ?? 2), Number(w.review_fail_hours ?? 24)) : undefined;
  const picksF = join(stateDir(), "picks.jsonl");
  const window = Number((((w.weights ?? {}) as Obj).window) ?? 6);
  const recent = (existsSync(picksF) ? readFileSync(picksF, "utf8").split("\n").filter(Boolean).slice(-200) : [])
    .map((l) => { try { return JSON.parse(l); } catch { return {}; } })
    .filter((p) => p.role === role).slice(-window);
  const qt = await quotaText(cfg);
  // A review of a commit base (a round delta) leaves out agents that can't diff against one (agents.<name>.base_commit).
  const commitBase = role === "review" && Boolean(base) && isCommitBase((ws ?? cfg._workspace ?? process.cwd()) as string, base!);
  const r0 = resolveRole(cfg, role);
  const missing = new Map<string, string>();
  for (const n of r0.mode === "fixed" ? r0.order : r0.pool) { const why = agents[n] && missingBinary(cfg, n); if (why) missing.set(n, why); }
  const { byAgent: liveByAgent, byAccount: liveByAccount } = liveCounts(liveChildren());
  const pickInput: PickInput = { cfg, role, level, implVendor, implAgent, exclude, reviewAgents, commitBase, net, missing, stats, quota: parseQuota(qt), windows: parseWindows(qt),
    blocks: new Set(Object.keys(loadBlocks())), recent, cooling, liveByAgent, liveByAccount };
  const res = choose(pickInput);
  for (const wn of res.warnings ?? []) console.error(`orq pick: ${m("warning", "aviso")}: ${wn}`);
  if (!res.best) {
    console.error(`orq pick: ${m("no candidate for ", "nenhum candidato para ")}${role}`
      + (res.notes.length ? `; ${res.notes.join("; ")}` : ""));
    return 3;
  }
  if (explain) explainCandidates(res);
  const pickedArgs = (candidate: NonNullable<typeof res.best>) => asArgs(candidate) + (classifyFile
    ? ` --level ${level}${classification ? ` --classification ${encodeLevelSuggestion(classification)}` : ""}` : "");
  if (record) {
    mkdirSync(stateDir(), { recursive: true });
    appendFileSync(picksF, JSON.stringify({ t: Math.floor(Date.now() / 1000), role, level, agent: res.best.agent,
      model: res.best.model }) + "\n");
  }
  let secondArgs: string | undefined;
  if (role === "review") {
    const policy = reviewPolicyOf(w);
    let lines: number | undefined;
    let decision = secondReview(policy, { count, level });
    const levels = Array.isArray(policy.levels) ? policy.levels.map(String) : ["heavy"];
    if (count === "auto" && policy.second === "auto" && !levels.includes(level) && base) {
      lines = diffLines(worktree, base);
      decision = secondReview(policy, { count, level, lines });
    }
    let secondPick: ReturnType<typeof pickSecondReview> | undefined;
    if (decision.want) {
      secondPick = pickSecondReview(pickInput, res.best);
      if (secondPick.result.best) {
        decision = secondReview(policy, { count, level, lines, scarcity: secondPick.result.best.scarcity });
        if (decision.want) secondArgs = pickedArgs(secondPick.result.best) + ctxForReview(implAgent, implVendor, level, net, !classifyFile);
      }
    }
    if (secondPick && !secondPick.result.best) {
      const reason = secondPick.result.notes.slice(-3).join("; ");
      decision = { want: false, why: `${decision.why}; no eligible agent${reason ? ` (${reason})` : ""}` };
      console.error(`orq pick: ${m("second reviewer unavailable", "segundo revisor indisponível")}: ${decision.why}`);
      if (count === "2") console.error(`orq pick: ${m("warning", "aviso")}: ${m("--count 2 requested, but no eligible second reviewer was found", "--count 2 solicitado, mas nenhum segundo revisor elegível foi encontrado")}`);
    } else if (!decision.want && count === "auto" && secondPick?.result.best) {
      console.error(`orq pick: ${m("second reviewer skipped", "segundo revisor ignorado")}: ${decision.why}`);
    }
    if (explain) {
      if (secondPick) {
        console.error(`second reviewer candidates (${secondPick.preference})`);
        explainCandidates(secondPick.result);
      }
      console.error(`second reviewer: ${decision.want && Boolean(secondPick?.result.best) ? "yes" : "no"} — ${decision.why}`);
    }
    if (record && secondArgs && secondPick?.result.best) {
      appendFileSync(picksF, JSON.stringify({ t: Math.floor(Date.now() / 1000), role, level, agent: secondPick.result.best.agent,
        model: secondPick.result.best.model }) + "\n");
    }
  }
  // A review pick carries its inputs to `orq agent`, which re-picks with them when the review ends without a verdict.
  const ctx = role !== "review" ? "" : ctxForReview(implAgent, implVendor, level, net, !classifyFile);
  console.log(pickedArgs(res.best) + ctx);
  if (secondArgs) console.log(secondArgs);
  return 0;
}

const ctxForReview = (implAgent: string | undefined, implVendor: string | undefined, level: string, net: boolean, includeLevel = true) =>
  (implAgent ? ` --impl-agent ${implAgent}` : implVendor ? ` --impl-vendor ${implVendor}` : "") + (includeLevel ? ` --level ${level}` : "") + (net ? " --net" : "");
