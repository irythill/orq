// orq pick — agent, model, effort and account for a role, from [roles] (fixed or auto), the history, quota and blocks.
// Prints the runner arguments (e.g. `-a codex -m gpt-6-sol -e low -c work`); each pick is recorded in
// <state dir>/picks.jsonl (that feeds rotation). Exit 3 = no candidate: ask the user.
// `orq pick fix --same <file>`: the implementer's saved pick, effort one level up (no choice, nothing recorded).
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCommitBase, missingBinary } from "../agents.js";
import { loadConfig, type Obj } from "../config.js";
import { m } from "../i18n.js";
import { asArgs, coolingDown, escalate, parseQuota, modelFor, parseWindows, pick as choose } from "../pick.js";
import { expand, stateDir } from "../paths.js";
import { collect, type Source } from "../quota.js";
import { PICK_ROLES, type PickRole, resolveRole, vendorOf } from "../roles.js";
import { collectRuns, rows } from "../stats.js";
import { load as loadBlocks } from "./block.js";

export const USAGE = `orq pick <impl|fix|worker|review|opinion|watchdog> [--level simple|medium|heavy] [--impl-vendor <v>|--impl-agent <a>]
         [--exclude-agent <a>]... [--review-agent <a>]... [-w <workspace>] [--base <ref>] [--net] [--explain] [--no-record]
orq pick fix --same <impl pick file>   same agent/model/account as the implementer, effort one level up`;

// The board refreshes this file; fresher than 10 min → no new quota requests.
const QCACHE = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "herdr-board.quota");

async function quotaText(cfg: Obj): Promise<string> {
  if (existsSync(QCACHE) && Date.now() - statSync(QCACHE).mtimeMs < 600_000) return readFileSync(QCACHE, "utf8");
  return (await collect((cfg.quota ?? {}) as Record<string, Source>)).join("\n");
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
  let level = "medium", implVendor: string | undefined, implAgent: string | undefined, ws: string | undefined;
  let explain = false, record = true, net = false, base: string | undefined;
  const exclude = new Set<string>(), reviewAgents = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--level") level = argv[++i];
    else if (a === "--impl-vendor") implVendor = argv[++i];
    else if (a === "--impl-agent") implAgent = argv[++i];
    else if (a === "--exclude-agent") exclude.add(argv[++i]);
    else if (a === "--review-agent") reviewAgents.add(argv[++i]);
    else if (a === "-w") ws = expand(argv[++i]);
    else if (a === "--base") base = argv[++i];
    else if (a === "--explain") explain = true;
    else if (a === "--net") net = true;
    else if (a === "--no-record") record = false;
    else { console.error(USAGE); return 2; }
  }
  const { cfg } = loadConfig(ws);
  if (process.env.ORQ_CONDUCTOR_AGENT) cfg._conductorAgent = process.env.ORQ_CONDUCTOR_AGENT;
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
  const res = choose({ cfg, role, level, implVendor, implAgent, exclude, reviewAgents, commitBase, net, missing, stats, quota: parseQuota(qt), windows: parseWindows(qt),
    blocks: new Set(Object.keys(loadBlocks())), recent, cooling });
  for (const wn of res.warnings ?? []) console.error(`orq pick: ${m("warning", "aviso")}: ${wn}`);
  if (!res.best) {
    console.error(`orq pick: ${m("no candidate for ", "nenhum candidato para ")}${role}`
      + (res.notes.length ? `; ${res.notes.join("; ")}` : ""));
    return 3;
  }
  if (explain) {
    for (const c of res.cands)
      console.error(`${c === res.best ? "→" : " "} ${res.mode === "fixed" ? "  fixed" : (c.score >= 0 ? "+" : "") + c.score.toFixed(3)}  `
        + `${c.agent.padEnd(12)} ${c.model.padEnd(24)} ${c.why}`);
    for (const n of res.notes) console.error(`  ${m("out", "fora")}: ${n}`);
  }
  if (record) {
    mkdirSync(stateDir(), { recursive: true });
    appendFileSync(picksF, JSON.stringify({ t: Math.floor(Date.now() / 1000), role, level, agent: res.best.agent,
      model: res.best.model }) + "\n");
  }
  // A review pick carries its inputs to `orq agent`, which re-picks with them when the review ends without a verdict.
  const ctx = role !== "review" ? "" : (implAgent ? ` --impl-agent ${implAgent}` : implVendor ? ` --impl-vendor ${implVendor}` : "") + ` --level ${level}`;
  console.log(asArgs(res.best) + ctx + (net ? " --net" : ""));
  return 0;
}
