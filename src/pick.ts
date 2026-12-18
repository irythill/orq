/** Selects an eligible agent, model, effort, and account for a role. */
import { isOff } from "./enabled.js";
import { agentDef, baseCommit, canNet, usesPrompt } from "./agents.js";
import type { Obj } from "./config.js";
import { m } from "./i18n.js";
import { humanReset } from "./quota.js";
import { legacyRole, type PickRole, resolveRole, vendorOf } from "./roles.js";
import type { Row } from "./stats.js";

/** name → highest % of 5h/week; null = no data ("?"); -1 = no limit ("-"). */
export type QuotaMap = Record<string, number | null>;

/** name → each window's %; absent = the QuotaMap figure counts for both windows. resetFive/resetWeek (epoch seconds)
 *  come along when the quota line carries them. */
export type WindowMap = Record<string, { five?: number; week?: number; resetFive?: number; resetWeek?: number;
  spanFive?: number; spanWeek?: number; asOf?: number; expired?: string; note?: string }>;

export interface PickInput {
  commitBase?: boolean; // the review base is a commit (a round delta): agents with base_commit = false are out
  net?: boolean; // the task needs the network (an API, a VPN): agents that can't get it (network = false, no net) are out
  cfg: Obj; role: PickRole; level: string; implVendor?: string; implAgent?: string; exclude: Set<string>;
  reviewAgents?: Set<string> /* watchdog: the agents that reviewed the issue */;
  missing?: Map<string, string> /* agent → why its CLI does not resolve */;
  stats: Row[]; quota: QuotaMap; windows?: WindowMap; blocks: Set<string>; recent: { agent: string; model?: string }[]; now?: number /* epoch s */;
  cooling?: Map<string, number> /* coolKey → failed reviews in a row (coolingDown) */;
  avoidVendors?: Set<string> /* prefer a reviewer outside these vendors; retried without this set if none pass */;
  avoidModels?: Set<string> /* models not to repeat when relaxing the vendor preference */;
  liveByAgent?: Map<string, number> /* agent → live children across every workspace (no .done yet) */;
  liveByAccount?: Map<string, number> /* acctKey(agent, account) → live children across every workspace */;
}
export interface Candidate {
  agent: string; model: string; effort?: string; acct?: string; score: number; why: string; scarcity: number;
}
export interface PickResult { mode: "fixed" | "auto"; best?: Candidate; cands: Candidate[]; notes: string[]; warnings?: string[] }

export type ReviewCount = "auto" | "1" | "2";
export interface SecondReviewDecision { want: boolean; why: string }

/** Decide whether policy and an explicit `--count` request call for a second review. */
export function secondReview(policy: Obj, input: { count: ReviewCount; level: string; lines?: number; scarcity?: number }): SecondReviewDecision {
  const count = input.count;
  if (count === "1") return { want: false, why: "count 1 requested" };
  if (count === "2") return { want: true, why: "count 2 requested" };
  const second = String(policy.second ?? "never");
  if (second === "never") return { want: false, why: "policy.review.second = never" };
  if (second === "always") return { want: true, why: "policy.review.second = always" };
  if (second !== "auto") return { want: false, why: `unknown policy.review.second = ${second}` };
  const levels = Array.isArray(policy.levels) ? policy.levels.map(String) : ["heavy"];
  const minLines = Number(policy.min_lines ?? 400);
  const levelHit = levels.includes(input.level);
  const linesHit = input.lines !== undefined && input.lines >= minLines;
  if (!levelHit && !linesHit) {
    const lineWhy = input.lines === undefined ? "diff size unavailable (--base missing or git diff failed)"
      : `${input.lines} lines < ${minLines}`;
    return { want: false, why: `level ${input.level} not in policy.review.levels; ${lineWhy}` };
  }
  const trigger = levelHit ? `level ${input.level} in policy.review.levels`
    : `${input.lines} lines ≥ ${minLines}`;
  const maxScarcity = Number(policy.max_scarcity ?? 0.5);
  if (input.scarcity !== undefined && input.scarcity > maxScarcity)
    return { want: false, why: `${trigger}; scarcity ${input.scarcity.toFixed(2)} > ${maxScarcity}` };
  return { want: true, why: trigger + (input.scarcity === undefined ? "" : `; scarcity ${input.scarcity.toFixed(2)} ≤ ${maxScarcity}`) };
}

/** "<name> 5h=NN% week=NN% [note]" lines → QuotaMap (same reading as the old orq-pick). */
export function parseQuota(text: string): QuotaMap {
  const out: QuotaMap = {};
  for (const line of text.split(/\r?\n/)) {
    const p = line.split(/\s+/);
    if (p.length < 3) continue;
    const vals = p.slice(1, 3).map((x) => x.replace(/.*=/, ""));
    if (vals.some((v) => v.startsWith("?"))) { out[p[0]] = null; continue; }
    const nums = vals.map((v) => v.replace(/%$/, "")).filter((v) => /^\d+$/.test(v)).map(Number);
    out[p[0]] = nums.length ? Math.max(...nums) : -1;
  }
  return out;
}

/** The same lines → each window's %, plus its reset time (epoch seconds) when the line carries one. */
export function parseWindows(text: string): WindowMap {
  const out: WindowMap = {};
  const num = (v?: string) => (v && /^\d+%$/.test(v) ? Number(v.slice(0, -1)) : undefined);
  for (const l of text.split(/\r?\n/)) {
    const r = /^(\S+) 5h=(\S+) week=(\S+)(?: reset5h=(\d+))?(?: resetweek=(\d+))?(?: span5h=(\d+))?(?: spanweek=(\d+))?(?: asof=(\d+))?/.exec(l.trim());
    if (!r) continue;
    // "[login expired: run `agy models`; last reading, 5 min ago]" → the part before the first ";" (the fix to show)
    const note = /\[([^\]]*)\]\s*$/.exec(l)?.[1].split(";")[0].trim();
    out[r[1]] = { five: num(r[2]), week: num(r[3]), ...(r[4] ? { resetFive: Number(r[4]) } : {}),
      ...(r[5] ? { resetWeek: Number(r[5]) } : {}), ...(r[6] ? { spanFive: Number(r[6]) } : {}),
      ...(r[7] ? { spanWeek: Number(r[7]) } : {}), ...(r[8] ? { asOf: Number(r[8]) } : {}), ...(note && EXPIRED.test(note) ? { expired: note } : note ? { note } : {}) };
  }
  return out;
}

// Both languages orq writes these notes in (the collectors' not-logged-in and expired-login texts).
/** agy's idle-token note (collector text, both languages). */
const IDLE = /token idle|token ocioso/i;
const EXPIRED = /login expired|login expirado|not logged in|no agy login|sem login/i;
/** Window lengths in seconds, unless the quota line publishes another (span5h/spanweek, minutes). */
const WINDOW_S = { five: 5 * 3600, week: 7 * 86400 };
/** An old reading's pressure fades toward this, halving its distance every STALE_HALF_S. */
const STALE_PRESSURE = 0.5, STALE_HALF_S = 6 * 3600;

/** "16h", "45m": the age of a reading in --explain. */
const ageText = (s: number) => (s >= 5400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 60)}m`);

/** Usage at the window's reset if the pace so far continues (used ÷ elapsed share); undefined when it can't be told:
 *  no figure or reset time, or under 10% of the window elapsed (too early to project). */
export function projected(pct: number | undefined, reset: number | undefined, size: number, now: number): number | undefined {
  if (pct === undefined || pct < 0 || reset === undefined) return undefined;
  const left = reset - now;
  if (left <= 0 || left > size) return undefined;
  const elapsed = (size - left) / size;
  return elapsed < 0.1 ? undefined : pct / elapsed;
}

const FIVE = { simple: 90, medium: 85, heavy: 80 } as Record<string, number>;
/** [5h limit, weekly limit] for a task level; an unknown level counts as medium. */
export function limitsFor(pol: Obj, level: string): [number, number] {
  const five = { ...FIVE, ...((pol.quota_5h ?? {}) as Record<string, number>) };
  return [Math.min(Number(five[level] ?? five.medium), Number(pol.quota_limit ?? 90)), Number(pol.quota_week ?? 95)];
}

/** The active or configured conductor (cfg._conductorAgent, set from ORQ_CONDUCTOR_AGENT, else roles.conductor.agent). */
export const conductorAgent = (cfg: Obj): string =>
  String(cfg._conductorAgent ?? ((cfg.roles as Obj | undefined)?.conductor as Obj | undefined)?.agent ?? "");

/** The headroom that applies to `agentName` on `account`: its own agents.<name>.headroom when set, else, only while
 *  it is the active conductor, [conductor].headroom — scoped to the conductor's own account (cfg._conductorAccount,
 *  set from ORQ_CONDUCTOR_ACCOUNT) when known, else (today's behavior) every account of that agent. Shared by
 *  `pick` (which account to use) and the running quota guard (src/quota-guard.ts), so both stop a child at the
 *  same limit. */
export function headroomFor(cfg: Obj, agentName: string, account: string | undefined): number {
  const a = ((cfg.agents ?? {}) as Record<string, Obj>)[agentName] ?? {};
  if (a.headroom !== undefined) return Math.max(0, Number(a.headroom));
  if (agentName !== conductorAgent(cfg)) return 0;
  const conductorHeadroom = Math.max(0, Number((cfg.conductor as Obj | undefined)?.headroom ?? 0));
  const conductorAccount = cfg._conductorAccount !== undefined ? String(cfg._conductorAccount) : undefined;
  return conductorAccount === undefined || account === conductorAccount ? conductorHeadroom : 0;
}

/** A level's spec: one "model@effort" or a list of candidates, each scored as its own (agent, model) pair. */
type Spec = string | string[];
type ModelRole = PickRole | "classify";

/** The agent's models section for a role; classifier uses `models.classify`, while fix/watchdog retain their fallbacks. */
function roleModels(a: Obj, role: ModelRole): Record<string, Spec> {
  const models = (a.models ?? {}) as Record<string, Record<string, Spec>>;
  if (role === "classify") return models.classify ?? {};
  const lr = legacyRole(role);
  return models[lr] ?? (lr === "fix" ? models.impl : lr === "watchdog" ? models.opinion ?? models.review : undefined) ?? {};
}

const specList = (spec: Spec | undefined) => (Array.isArray(spec) ? spec : spec ? [spec] : []).map(String).filter(Boolean)
  .map((x) => { const [model, effort] = x.split("@"); return [model, effort || undefined] as [string, string | undefined]; });

/** Every candidate model for the role/level, in the order configured; undefined when none is. */
export function modelsFor(a: Obj, role: ModelRole, level: string): [string, string | undefined][] | undefined {
  if (a.models === undefined) return [["", undefined]]; // no models configured: the CLI's default
  const ms = roleModels(a, role);
  const list = specList(ms[level] ?? ms.default ?? ms.medium ?? ms.simple);
  return list.length ? list : undefined;
}

/** The first candidate model for the role/level. */
export function modelFor(a: Obj, role: ModelRole, level: string): [string, string | undefined] | undefined {
  return modelsFor(a, role, level)?.[0];
}

const LEVELS = ["simple", "medium", "heavy"];

/** True when the role's level makes no difference for this agent: only `default` is configured, or every level
 *  (simple/medium/heavy) resolves to the same model and effort — e.g. the effort is baked into the model name
 *  (`...-high`). `--level` then has nothing to change, which is worth a warning. */
export function levelless(a: Obj, role: PickRole): boolean {
  if (a.models === undefined) return false; // no models configured at all: the CLI's own default, not a pick concern
  const sets = new Set<string>();
  for (const level of LEVELS) {
    const cs = modelsFor(a, role, level);
    sets.add(cs ? cs.map(([mo, ef]) => `${mo}@${ef ?? ""}`).sort().join(",") : "");
  }
  return sets.size <= 1;
}

/** The warning text for `levelless`. */
export const levelWarning = (agent: string, role: PickRole) =>
  m(`${agent}'s ${role} models don't vary by level: --level changes nothing for it (only "default", or every level resolves to the same model+effort)`,
    `os modelos de ${role} de ${agent} não variam por nível: --level não muda nada para ele (só "default", ou todo nível resolve pro mesmo modelo+esforço)`);

// --- per-model quota ---------------------------------------------------------------------------------------------------
// A collector may add lines "<account>/<model> 5h=.. week=.." or "<account>/<family>+<family> ..." (antigravity: one per model
// group, plus a model a run found exhausted). The model a pick is about
// to choose is checked against its own line, and an exhausted one gives way to a lighter model the agent has configured.
const LEVEL_RANK: Record<string, number> = { simple: 0, medium: 1, default: 1, heavy: 2 };

/** The quota line key for a configured model: the exact id, else the id without its -low/-medium/-high suffix, plain or
 *  as "<base>-tiered" (one bucket serves all three efforts of a tiered model), else a group key ("claude+gpt") that
 *  names the id's first word. */
export function modelKey(model: string, keys: string[]): string | undefined {
  const id = model.split("/").pop() ?? model;
  const base = id.replace(/-(low|medium|high|xhigh)$/, "");
  const fam = id.split("-")[0].toLowerCase();
  return [id, base, `${base}-tiered`].find((k) => keys.includes(k)) ?? keys.find((k) => k.split("+").includes(fam));
}

/** The models of an agent's role section lighter than `level`, the closest first, without repeats of `tried`. */
export function lighterModels(a: Obj, role: PickRole, level: string, tried: string[]): [string, string | undefined][] {
  if (!a.models) return [];
  const ms = roleModels(a, role);
  const rank = LEVEL_RANK[level] ?? 1, seen = new Set(tried);
  const out: [string, string | undefined][] = [];
  for (const [, spec] of Object.entries(ms).filter(([lv]) => (LEVEL_RANK[lv] ?? 1) < rank)
      .sort((x, y) => (LEVEL_RANK[y[0]] ?? 1) - (LEVEL_RANK[x[0]] ?? 1))) {
    for (const [model, effort] of specList(spec)) {
      if (seen.has(model)) continue;
      seen.add(model); out.push([model, effort]);
    }
  }
  return out;
}

const WEIGHTS = { quality: 0.4, tokens: 0.45, speed: 0.15, looping: 0.2, hallucination: 0.2, rotation: 0.2, scarcity: 0.6, shared: 1.5,
  prefer: 0.3, explore: 0.1, explore_streak: 2, min_samples: 8, window: 6 };
export const weights = (cfg: Obj) =>
  ({ ...WEIGHTS, ...((((cfg.policy ?? {}) as Obj).weights ?? {}) as Partial<typeof WEIGHTS>) });

/** The merged definition (built-in + config) can review a commit base (agents.<name>.base_commit); an agent that can't be resolved can't. */
function takesBaseCommit(cfg: Obj, name: string): boolean {
  try { return baseCommit(agentDef(cfg, name)); } catch { return false; }
}

/** The merged definition (built-in + config) can reach the network in a run; an agent that can't be resolved can't. */
function takesNet(cfg: Obj, name: string): boolean {
  try { return canNet(agentDef(cfg, name)); } catch { return false; }
}

/** The merged definition (built-in + config) takes a prompt; an agent that can't be resolved doesn't. */
function takesPrompt(cfg: Obj, name: string): boolean {
  try { return usesPrompt(agentDef(cfg, name)); } catch { return false; }
}

/** Retired config keys: still read where safe (reserve → shared), otherwise ignored, with a warning either way. */
export function legacyWarnings(cfg: Obj): string[] {
  const out: string[] = [];
  const pol = (cfg.policy ?? {}) as Obj;
  if (pol.pacing_penalty !== undefined)
    out.push(m("policy.pacing_penalty is ignored: account pace is now part of weights.scarcity (0 = off)",
      "policy.pacing_penalty é ignorado: o ritmo da conta agora entra em weights.scarcity (0 = desliga)"));
  if ((pol.weights as Obj | undefined)?.reserve !== undefined)
    out.push(m("policy.weights.reserve is ignored: use weights.scarcity and weights.shared",
      "policy.weights.reserve é ignorado: use weights.scarcity e weights.shared"));
  for (const [n, a] of Object.entries((cfg.agents ?? {}) as Record<string, Obj>))
    if (a.reserve !== undefined && a.shared === undefined)
      out.push(m(`agents.${n}.reserve is deprecated: read as shared = ${a.reserve}`,
        `agents.${n}.reserve está obsoleto: lido como shared = ${a.reserve}`));
  return out;
}

/** The key of an (agent, model) pair in a cooling map: the model as orq stats records it. */
export const coolKey = (agent: string, model: string) => `${agent}\t${model.split("/").pop() || "default"}`;

/** The key of an (agent, account) pair in a live-children map: two agents can each have an account of the same
 *  name (e.g. two "work" accounts), so a live count keyed by account name alone would conflate them. */
export const acctKey = (agent: string, account: string) => `${agent}\t${account}`;

/** (agent, model) pairs whose last `streak` review runs within `hours` all failed → how many failed in a row. */
export function coolingDown(runs: { role: string; agent: string; model: string; ok: boolean; at: number }[], streak: number,
    hours: number, now = Date.now()): Map<string, number> {
  const out = new Map<string, number>();
  if (streak <= 0) return out;
  const byPair = new Map<string, boolean[]>();
  for (const r of runs.filter((x) => x.role === "review" && x.at >= now - hours * 3_600_000).sort((x, y) => y.at - x.at)) {
    const k = coolKey(r.agent, r.model);
    byPair.set(k, [...(byPair.get(k) ?? []), r.ok]);
  }
  for (const [k, oks] of byPair) {
    const n = oks.findIndex(Boolean);
    const fails = n < 0 ? oks.length : n;
    if (fails >= streak) out.set(k, fails);
  }
  return out;
}

export function pick(inp: PickInput): PickResult {
  const warnings = legacyWarnings(inp.cfg);
  const done = (r: PickResult) => {
    const a = r.best && ((inp.cfg.agents ?? {}) as Record<string, Obj>)[r.best.agent];
    const all = a && levelless(a, inp.role) ? [...warnings, levelWarning(r.best!.agent, inp.role)] : warnings;
    return all.length ? { ...r, warnings: all } : r;
  };
  // The issue's reviewers (watchdog) and a review cool-down are out only while someone else passes every filter.
  const once = (x: PickInput) => {
    const first = pickOnce(x);
    if (first.best || x.role !== "watchdog" || !x.reviewAgents?.size) return first;
    const again = pickOnce({ ...x, reviewAgents: undefined });
    return again.best ? again : first;
  };
  const first = once(inp);
  if (first.best || !inp.cooling?.size) return done(first);
  const again = once({ ...inp, cooling: undefined });
  return done(again.best ? again : first);
}

/** Pick the second reviewer, preferring a vendor outside both existing reviewers, then a different model. */
export function pickSecondReview(input: PickInput, first: Candidate): { result: PickResult; preference: "third-vendor" | "other-model" } {
  const agents = (input.cfg.agents ?? {}) as Record<string, Obj>;
  const firstVendor = vendorOf(first.agent, agents[first.agent]);
  const avoidVendors = new Set([input.implVendor, firstVendor].filter((x): x is string => Boolean(x)));
  const exclude = new Set(input.exclude);
  exclude.add(first.agent);
  if (input.implAgent) exclude.add(input.implAgent);
  const strict = pick({ ...input, exclude, avoidVendors, avoidModels: undefined });
  if (strict.best) return { result: strict, preference: "third-vendor" };
  const avoidModels = new Set([first.model, first.model.split("/").pop()!]);
  const relaxed = pick({ ...input, exclude, avoidVendors: undefined, avoidModels });
  return { result: { ...relaxed, notes: [...strict.notes, ...relaxed.notes] }, preference: "other-model" };
}

const LOOP_ROLES = new Set<PickRole>(["impl", "fix", "worker"]);
const HALLUC_ROLES = new Set<PickRole>(["impl", "fix", "worker", "review", "opinion", "watchdog"]);

function pickOnce(inp: PickInput): PickResult {
  const { cfg, role, level } = inp;
  const agents = (cfg.agents ?? {}) as Record<string, Obj>;
  const conductor = conductorAgent(cfg);
  const pol = (cfg.policy ?? {}) as Obj;
  const [base5, baseWeek] = limitsFor(pol, level);
  const w = weights(cfg);
  const now = inp.now ?? Date.now() / 1000;
  const res = resolveRole(cfg, role);
  const names = res.mode === "fixed" ? res.order : res.pool;
  const notes: string[] = [];
  const out = (n: string, why: string) => { notes.push(`${n}: ${why}`); };
  const pass: (Omit<Candidate, "score" | "why"> & { a: Obj; st?: Row; judged: Row[]; scarcity: number; pace?: number; age?: number; shared: boolean })[] = [];

  // Only with someone else to ask: a single agent must still be able to review.
  const someoneElse = names.some((n) => n !== inp.implAgent && agents[n]);
  const otherVendor = names.some((n) => n !== inp.implAgent && agents[n] && vendorOf(n, agents[n]) !== inp.implVendor);
  for (const name of names) {
    const a = agents[name];
    if (!a) { out(name, m("not declared in [agents]", "não declarado em [agents]")); continue; }
    if (inp.exclude.has(name)) { out(name, m("excluded (--exclude-agent)", "excluído (--exclude-agent)")); continue; }
    if (isOff(a.enabled)) { out(name, m(`disabled (orq agent on ${name})`, `desligado (orq agent on ${name})`)); continue; }
    if (inp.blocks.has(name)) { out(name, m("blocked (orq block -l)", "bloqueado (orq block -l)")); continue; }
    const maxParallel = Number(a.max_parallel ?? 0);
    if (maxParallel > 0) {
      const live = inp.liveByAgent?.get(name) ?? 0;
      if (live >= maxParallel) { out(name, `held: max_parallel ${live}/${maxParallel}`); continue; }
    }
    const gone = inp.missing?.get(name);
    if (gone) { out(name, gone); continue; }
    if ((role === "review" || role === "opinion" || role === "watchdog") && name === inp.implAgent && someoneElse) {
      out(name, m("it implemented this code", "foi quem implementou")); continue;
    }
    if (role === "watchdog" && inp.reviewAgents?.has(name)) {
      out(name, m("it reviewed this issue", "foi quem revisou")); continue;
    }
    if ((role === "review" || role === "opinion" || role === "watchdog") && res.rule === "other-vendor" && inp.implVendor && otherVendor
        && vendorOf(name, a) === inp.implVendor) {
      out(name, m("same vendor as the implementer", "mesmo fornecedor do implementador")); continue;
    }
    if (role === "review" && inp.avoidVendors?.has(vendorOf(name, a) ?? "")) {
      out(name, m("same vendor as an existing reviewer", "mesmo fornecedor de um revisor existente")); continue;
    }
    if (role === "review" && inp.commitBase && !takesBaseCommit(cfg, name)) {
      out(name, m("can't review a commit base (base_commit = false)", "não revisa uma base que é commit (base_commit = false)")); continue;
    }
    if (inp.net && !takesNet(cfg, name)) { out(name, m("no network (network = false, no net)", "sem rede (network = false, sem net)")); continue; }
    if (role === "watchdog" && !takesPrompt(cfg, name)) { out(name, m("ignores prompts (a review tool)", "ignora prompts (ferramenta de revisão)")); continue; }
    const configured = modelsFor(a, role, level);
    if (!configured) { out(name, m(`no model for ${role}/${level}`, `sem modelo para ${role}/${level}`)); continue; }
    const modelFiltered = role === "review" && inp.avoidModels?.size
      ? configured.filter(([mo]) => !inp.avoidModels!.has(mo) && !inp.avoidModels!.has(mo.split("/").pop() ?? mo)) : configured;
    if (!modelFiltered.length) { out(name, m("same model as an existing reviewer", "mesmo modelo de um revisor existente")); continue; }
    const cooled = modelFiltered.filter(([mo]) => inp.cooling?.has(coolKey(name, mo)));
    const mfs = modelFiltered.filter((c) => !cooled.includes(c));
    if (cooled.length) {
      const what = cooled.map(([mo]) => `${mo || "default"} (${inp.cooling!.get(coolKey(name, mo))}x)`).join(", ");
      out(name, m(`cooling down: its latest reviews ended without a verdict: ${what}`, `em pausa: as últimas revisões terminaram sem veredito: ${what}`));
      if (!mfs.length) continue;
    }
    // Quota: an agent with several accounts (claude) prefers one not projecting past the limit, then the least used.
    const qn = (a.quota as string[] | undefined) ?? [];
    const explicitHeadroom = a.headroom !== undefined ? Math.max(0, Number(a.headroom)) : undefined;
    const limit5 = (acct: string) => base5 - headroomFor(cfg, name, acct), limitWeek = (acct: string) => baseWeek - headroomFor(cfg, name, acct);
    // An account over its own max_parallel (agents.<x>.accounts.<n>.max_parallel) is held, same as a blocked one.
    const acctAccounts = (a.accounts as Record<string, Obj> | undefined) ?? {};
    const acctHold = (n: string): string | undefined => {
      if (isOff(acctAccounts[n]?.enabled)) return m("disabled", "desligado");
      if (inp.blocks.has(n)) return m("blocked", "bloqueado");
      const mp = Number(acctAccounts[n]?.max_parallel ?? 0), live = inp.liveByAccount?.get(acctKey(name, n)) ?? 0;
      return mp > 0 && live >= mp ? `held: max_parallel ${live}/${mp} (account ${n})` : undefined;
    };
    const held = qn.map((n) => [n, acctHold(n)] as const).filter(([, why]) => why);
    const accs = qn.filter((n) => !acctHold(n)).map((n) => [n, n in inp.quota ? inp.quota[n] : -1] as const);
    if (qn.length && !accs.length) {
      out(name, held.length ? held.map(([n, why]) => `${n}: ${why}`).join(", ") : m("all accounts blocked", "todas as contas bloqueadas"));
      continue;
    }
    const fix = accs.map(([n]) => inp.windows?.[n]?.expired).filter((x): x is string => Boolean(x));
    if (accs.length && fix.length === accs.length) { out(name, fix[0]); continue; }
    // An idle agy token with nothing cached: the fix is one agy run, not a quota number.
    const noRead = m("no reading yet: run `agy models` once", "sem leitura ainda: rode `agy models` uma vez");
    const idleNoData = ([n, v]: readonly [string, number | null]) => v === null && IDLE.test(inp.windows?.[n]?.note ?? "");
    if (accs.length && accs.every(idleNoData)) { out(name, noRead); continue; }
    const under = ([n, v]: readonly [string, number | null]) => {
      const q = inp.windows?.[n];
      return !q?.expired && v !== null && (q?.five ?? (q ? -1 : v)) < limit5(n) && (q?.week ?? (q ? -1 : v)) < limitWeek(n);
    };
    const usable = accs.filter(under);
    if (accs.length && !usable.length) {
      const detail = accs.map(([n, v]) => {
        const q = inp.windows?.[n], vn = v ?? -1;
        if (q?.expired) return `${n}: ${q.expired}`;
        if (idleNoData([n, v])) return `${n}: ${noRead}`;
        const five = q?.five ?? (q ? -1 : vn), week = q?.week ?? (q ? -1 : vn);
        const fiveOver = five >= limit5(n), weekOver = week >= limitWeek(n);
        // The account is usable again only once every over-limit window has reset: the latest of their reset times.
        // If one of them has no reset time, that time can't be promised at all.
        const known = [fiveOver ? q?.resetFive : undefined, weekOver ? q?.resetWeek : undefined]
          .filter((t): t is number => t !== undefined);
        const allKnown = (fiveOver || weekOver) && (!fiveOver || q?.resetFive !== undefined) && (!weekOver || q?.resetWeek !== undefined);
        // A conductor-scoped headroom (unlike the explicit, uniform agents.<x>.headroom) can differ per account: the
        // header below shows the base limits, so this account's own reduced limit must be spelled out here too.
        const h = headroomFor(cfg, name, n);
        const headroomNote = h && explicitHeadroom === undefined
          ? ` (5h ${limit5(n)}% / ${m("week", "semana")} ${limitWeek(n)}%, headroom ${h})` : "";
        return `${n}=${v}` + (q?.note ? ` (${q.note})` : "") + headroomNote
          + (allKnown ? ` (${m("back", "volta")} ${humanReset(Math.max(...known))})` : "");
      }).join(", ");
      const [h5, hw] = explicitHeadroom !== undefined ? [base5 - explicitHeadroom, baseWeek - explicitHeadroom] : [base5, baseWeek];
      out(name, `${m("quota", "cota")} >= 5h ${h5}% / ${m("week", "semana")} ${hw}% ${m("or no data", "ou sem dados")}`
        + (explicitHeadroom ? ` (headroom ${explicitHeadroom})` : "") + ` (${detail})`);
      continue;
    }
    const sharedSpec = a.shared ?? a.reserve ?? name === conductor;
    const isShared = (n: string) => (Array.isArray(sharedSpec) ? sharedSpec.map(String).includes(n) : Boolean(sharedSpec));
    const scarcityOf = (n: string, v: number) => {
      const q = inp.windows?.[n], at = Math.min(q?.asOf ?? now, now), age = now - at;
      const p5 = projected(q?.five, q?.resetFive, (q?.spanFive ? q.spanFive * 60 : WINDOW_S.five), at);
      const pw = projected(q?.week, q?.resetWeek, (q?.spanWeek ? q.spanWeek * 60 : WINDOW_S.week), at);
      const five = p5 ?? (q ? q.five : v), week = pw ?? (q ? q.week : v);
      const ratios = [[five, limit5(n)], [week, limitWeek(n)]].filter(([x, l]) => x !== undefined && x >= 0 && l! > 0).map(([x, l]) => x! / l!);
      const trust = 0.5 ** (age / STALE_HALF_S), read = ratios.length ? Math.max(...ratios) : 0;
      const pressure = (trust * read + (1 - trust) * STALE_PRESSURE) * (isShared(n) ? w.shared : 1);
      return { scarcity: (Math.min(pressure, 2) / 2) ** 2, pace: Math.max(p5 ?? 0, pw ?? 0) || undefined, shared: isShared(n),
        age: age >= 60 ? age : undefined };
    };
    const ranked = usable.map(([n, v]) => ({ n, v: v!, ...scarcityOf(n, v!) }))
      .sort((x, y) => (w.scarcity > 0 ? x.scarcity - y.scarcity : 0) || x.v - y.v);
    // Per-model buckets: an exhausted candidate drops out; with none left, a lighter model of the agent; with none of those,
    // the next account in scarcity order.
    const bucketsOf = (acc: string) => {
      const mkeys = Object.keys(inp.windows ?? {}).filter((k) => k.startsWith(`${acc}/`)).map((k) => k.slice(acc.length + 1));
      if (!mkeys.length) return { found: mfs, skipped: [] as string[] };
      const over = (model: string) => {
        const k = modelKey(model, mkeys), q = k ? inp.windows?.[`${acc}/${k}`] : undefined;
        if (!q) return undefined;
        const five = (q.five ?? -1) >= limit5(acc), week = (q.week ?? -1) >= limitWeek(acc);
        if (!five && !week) return undefined;
        const at = [five ? q.resetFive : undefined, week ? q.resetWeek : undefined].filter((t): t is number => t !== undefined);
        return `${model} ${five ? `5h ${q.five}%` : `${m("week", "semana")} ${q.week}%`}`
          + (at.length ? ` (${m("back", "volta")} ${humanReset(Math.max(...at))})` : "");
      };
      const skipped: string[] = [];
      let found = mfs.filter((c) => { const why = over(c[0]); if (why) skipped.push(why); return !why; });
      if (!found.length) {
        for (const cand of lighterModels(a, role, level, mfs.map((c) => c[0]))) {
          const why = over(cand[0]);
          if (!why) { found = [cand]; break; }
          skipped.push(why);
        }
      }
      return { found, skipped };
    };
    let mfx = mfs, chosen: (typeof ranked)[number] | undefined;
    const exhausted: string[] = [];
    for (const r of ranked) {
      const { found, skipped } = bucketsOf(r.n);
      exhausted.push(...skipped.map((x) => (ranked.length > 1 ? `${r.n}: ${x}` : x)));
      if (found.length) { chosen = r; mfx = found; break; }
    }
    if (ranked.length && !chosen) { out(name, `${m("every model over its quota", "todo modelo acima da cota")}: ${exhausted.join(", ")}`); continue; }
    if (exhausted.length) out(name, `${m("quota exhausted", "cota esgotada")}: ${exhausted.join(", ")}; ${m("using", "usando")} ${mfx.map((c) => c[0]).join(", ")}`);
    const acct = qn.length > 1 ? chosen?.n : undefined;
    const statRole = role === "fix" || role === "worker" ? "impl" : role;
    // One candidate per (agent, model) pair, each scored on its own stats row; a fixed role takes the first model.
    for (const [model, effort] of res.mode === "fixed" ? mfx.slice(0, 1) : mfx) {
      const stOf = (sr: string) => inp.stats.find((r) => r.role === sr && r.agent === name && r.model === (model.split("/").pop() || "default"));
      const st = stOf(statRole) ?? (role === "watchdog" ? stOf("review") : undefined); // no watchdog runs yet: its review record
      // Looping/hallucination of an implementer sit on its impl and fix rows (a fix round reuses the impl prefix).
      const judged = (statRole === "impl" ? [st, stOf("fix")] : [st]).filter((r): r is Row => Boolean(r));
      pass.push({ agent: name, model, effort, acct, a, st, judged, scarcity: chosen?.scarcity ?? 0, pace: chosen?.pace, age: chosen?.age,
        shared: chosen ? chosen.shared : isShared(name) });
    }
    if (res.mode === "fixed") break; // the first that passes wins
  }

  if (res.mode === "fixed") {
    const c = pass[0];
    const best = c && { agent: c.agent, model: c.model, effort: c.effort, acct: c.acct, score: 0, scarcity: c.scarcity,
      why: m(`fixed by [roles.${res.section}]`, `fixo em [roles.${res.section}]`) };
    return { mode: "fixed", best, cands: best ? [best] : [], notes };
  }

  // Each axis blends the agent's prior with what was measured, (prior·k + observed·n) / (k + n) with k = min_samples,
  // so a couple of runs already move the score instead of being ignored until the threshold.
  const k = Math.max(0, w.min_samples);
  const few = (st?: Row) => (st?.n ?? 0) < k;
  const blend = (prior: number, obs: number | undefined, n: number) =>
    obs === undefined || k + n <= 0 ? prior : (prior * k + obs * n) / (k + n);
  // The reference cost/time is the best of the well-sampled agents, or of everyone measured when none is.
  const best = (vals: { v: number; solid: boolean }[]) => {
    const solid = vals.filter((x) => x.solid);
    const use = solid.length ? solid : vals;
    return use.length ? Math.min(...use.map((x) => x.v)) : undefined;
  };
  // Delivery: implementers by first-review approval once 3 verdicts exist, everyone else by answered runs.
  const approvedOf = (st?: Row) => role === "impl" && st?.approved != null && st.n_appr >= 3;
  const successOf = (st?: Row) => (st ? (approvedOf(st) ? st.approved! : st.ok) / 100 : undefined);
  // Compare one token measure across the whole pick; otherwise the larger weighted values unfairly lose to raw counts.
  const measuredTokens = pass.filter((c) => c.st?.new != null || c.st?.wtok != null);
  const weighted = measuredTokens.length > 0 && measuredTokens.every((c) => c.st?.wtok != null);
  // Median run tokens ÷ the share of runs that deliver (floored, so 0% isn't infinite).
  const costOf = (st?: Row) => {
    const tokens = weighted ? st?.wtok : st?.new;
    return tokens == null ? undefined : tokens / Math.max(successOf(st) ?? 0, 0.1);
  };
  const refTok = best(pass.filter((c) => costOf(c.st)).map((c) => ({ v: costOf(c.st)!, solid: !few(c.st) })));
  const refMin = best(pass.filter((c) => c.st?.min).map((c) => ({ v: Math.max(c.st!.min!, 0.1), solid: !few(c.st) })));
  const axis = (label: string, prior: number, obs: number | undefined, n: number) => {
    const v = blend(prior, obs, n);
    return { v, txt: `${label}=${v.toFixed(2)}` + (obs === undefined ? "" : `(${prior.toFixed(2)}→${obs.toFixed(2)})`) };
  };
  const cands: Candidate[] = pass.map((c) => {
    const prior = Number(c.a.prior ?? 0.6), n = c.st?.n ?? 0;
    const appr = approvedOf(c.st), cost = costOf(c.st);
    const d = axis(m("delivery", "entrega"), prior, successOf(c.st), appr ? c.st!.n_appr : n);
    const t = axis(m("economy", "economia"), prior, cost && refTok ? Math.min(1, refTok / cost) : undefined, n);
    const economy = `${t.txt} (${weighted ? m("weighted tokens", "tokens ponderados") : m("new tokens", "tokens novos")})`;
    const s = axis(m("speed", "rapidez"), prior, c.st?.min && refMin ? Math.min(1, refMin / Math.max(c.st.min, 0.1)) : undefined, n);
    // Share of judged runs without the failure, over the rows that measured it.
    const clean = (key: "loop" | "halluc") => {
      const rs = c.judged.filter((r) => r[key] != null && (r[`n_${key}`] ?? 0) > 0), nn = rs.reduce((x, r) => x + r[`n_${key}`]!, 0);
      return { obs: nn ? 1 - rs.reduce((x, r) => x + r[key]! * r[`n_${key}`]!, 0) / 100 / nn : undefined, nn };
    };
    const lc = clean("loop"), hc = clean("halluc");
    const lp = LOOP_ROLES.has(role) ? axis(m("loop-free", "sem-loop"), prior, lc.obs, lc.nn) : undefined;
    const hl = HALLUC_ROLES.has(role) ? axis(m("grounded", "fundamentado"), prior, hc.obs, hc.nn) : undefined;
    const used = inp.recent.filter((p) => p.agent === c.agent).length;
    // Exploration fades as samples come in and stops after explore_streak picks of the pair in a row (rotation stays per agent).
    const same = (p: { agent: string; model?: string }) => p.agent === c.agent && (p.model === undefined || p.model === c.model);
    let streak = 0;
    for (let i = inp.recent.length - 1; i >= 0 && same(inp.recent[i]); i--) streak++;
    const capped = few(c.st) && streak >= w.explore_streak;
    const explore = few(c.st) && !capped ? w.explore * (k - n) / k : 0;
    const scarce = w.scarcity * c.scarcity;
    const tags = [c.pace ? `${m("pace", "ritmo")}=${Math.round(c.pace)}%` : "", c.shared ? m("shared", "compartilhada") : "",
      c.age ? `${m("reading", "leitura")}=${ageText(c.age)} ${m("old", "atrás")}` : ""].filter(Boolean).join(",");
    const preferred = Boolean(res.mode === "auto" && res.prefer?.includes(c.agent)) && w.prefer > 0;
    const score = w.quality * d.v + w.tokens * t.v + w.speed * s.v + w.looping * (lp?.v ?? 0) + w.hallucination * (hl?.v ?? 0)
      - w.rotation * used
      - scarce + (preferred ? w.prefer : 0) + explore;
    const why = `${d.txt} ${economy} ${s.txt} ${lp ? `${lp.txt} ` : ""}${hl ? `${hl.txt} ` : ""}${m("rotation", "rodízio")}=-${used} `
      + (scarce >= 0.005 || c.shared || c.age ? `${m("scarcity", "escassez")}=-${scarce.toFixed(2)}${tags ? `(${tags})` : ""} ` : "")
      + (preferred ? `${m("opinion", "opinião")}=+${w.prefer.toFixed(2)} ` : "")
      + (explore ? `${m("explore", "explorar")}=+${explore.toFixed(2)} ` : "")
      + (capped ? `${m("explore capped", "exploração limitada")}(${streak}x) ` : "")
      + (few(c.st) ? `${m("few samples", "poucos dados")}(n=${n})` : `n=${n}`);
    return { agent: c.agent, model: c.model, effort: c.effort, acct: c.acct, score, why, scarcity: c.scarcity };
  }).sort((x, y) => y.score - x.score);
  return { mode: "auto", best: cands[0], cands, notes };
}

export const EFFORTS = ["low", "medium", "high"];

/** A fix continues the implementer's session: the same runner arguments (agent, model, account) with the effort one
 *  level up, capped at high. Keeping the model keeps the session's prompt cache; an unknown or absent effort stays. */
export function escalate(args: string): string {
  const p = args.trim().split(/\s+/);
  const i = p.indexOf("-e");
  const at = i >= 0 ? EFFORTS.indexOf(p[i + 1]) : -1;
  if (at >= 0) p[i + 1] = EFFORTS[Math.min(at + 1, EFFORTS.length - 1)];
  return p.join(" ");
}

/** The arguments for the agent runner, e.g. "-a codex -m gpt-6-sol -e low -c work". */
export const asArgs = (c: Candidate) =>
  `-a ${c.agent}` + (c.model ? ` -m ${c.model}` : "") + (c.effort ? ` -e ${c.effort}` : "") + (c.acct ? ` -c ${c.acct}` : "");
