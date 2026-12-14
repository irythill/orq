// orq models — the configured models of each agent checked against what its CLI lists (agents.<name>.list_models).
import { agentDef, listModels } from "../agents.js";
import { loadConfig, type Obj } from "../config.js";
import { m } from "../i18n.js";

export const USAGE = `orq models [<agent>...] [--json]      configured models vs the agent's list_models: gone ones, unused ones`;

export interface ModelCheck {
  agent: string;
  configured: { model: string; where: string[] }[];
  /** undefined: the agent has no list_models, or it failed. */
  listed?: string[];
  missing: { model: string; where: string[] }[];
  unused: string[];
}

const short = (id: string) => id.split("/").pop()!;

/** model id → the `<role>.<level>` slots that name it, in config order. */
export function configuredModels(a: Obj): { model: string; where: string[] }[] {
  const out = new Map<string, string[]>();
  for (const [role, levels] of Object.entries((a.models ?? {}) as Record<string, Record<string, unknown>>))
    for (const [level, spec] of Object.entries(levels ?? {}))
      for (const s of (Array.isArray(spec) ? spec : [spec]).map(String)) {
        const model = s.split("@")[0];
        if (!model || model === "auto") continue;
        out.set(model, [...(out.get(model) ?? []), `${role}.${level}`]);
      }
  return [...out].map(([model, where]) => ({ model, where }));
}

/** Pure comparison: a configured model counts as listed by its full id or its last path segment. */
export function compareModels(agent: string, configured: ModelCheck["configured"], listed?: string[]): ModelCheck {
  if (!listed) return { agent, configured, missing: [], unused: [] };
  const ids = new Set(listed.flatMap((x) => [x, short(x)]));
  const used = new Set(configured.flatMap((c) => [c.model, short(c.model)]));
  return { agent, configured, listed,
    missing: configured.filter((c) => !ids.has(c.model) && !ids.has(short(c.model))),
    unused: listed.filter((x) => !used.has(x) && !used.has(short(x))) };
}

export function models(argv: string[]): number {
  const json = argv.includes("--json");
  const names = argv.filter((x) => !x.startsWith("-"));
  const cfg = loadConfig().cfg;
  const agents = (cfg.agents ?? {}) as Record<string, Obj>;
  const pick = names.length ? names : Object.keys(agents);
  const checks: ModelCheck[] = [];
  for (const name of pick) {
    let def;
    try { def = agentDef(cfg, name); } catch (e) { console.error((e as Error).message); return 2; }
    checks.push(compareModels(name, configuredModels(agents[name] ?? {}), listModels(name, def, true)));
  }
  const bad = checks.some((c) => c.missing.length);
  if (json) { console.log(JSON.stringify(checks, null, 2)); return bad ? 1 : 0; }
  for (const c of checks) {
    if (!c.listed) {
      console.log(`${c.agent}: ${m("no list_models (not checked)", "sem list_models (não verificado)")}`);
      continue;
    }
    console.log(`${c.agent}: ${c.configured.length - c.missing.length}/${c.configured.length} ${m("configured models listed", "modelos configurados listados")}`);
    for (const x of c.missing) console.log(`  ✗ ${x.model} (${x.where.join(", ")}) — ${m("gone from the listing: orq agent will refuse it", "sumiu da listagem: o orq agent vai recusar")}`);
    if (c.unused.length) console.log(`  + ${m("not in any level", "fora de qualquer nível")}: ${c.unused.join(", ")}`);
  }
  return bad ? 1 : 0;
}
