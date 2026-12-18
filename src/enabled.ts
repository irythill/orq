// Lasting on/off switch for agents and accounts: `enabled = false` under [agents.<x>] or [agents.<x>.accounts.<n>].
// Unlike `orq block`, it never expires. `orq agent off|on` writes it; `orq pick` skips what is off; `orq dash` lists it.
import { existsSync, readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { loadConfig, type Obj } from "./config.js";
import { writeAtomic } from "./fsutil.js";
import { m } from "./i18n.js";
import { userConfigFile } from "./paths.js";
import { setTomlLiteral } from "./toml-set.js";

export const USAGE = "orq agent off|on <agent> [<account>]   take an agent (or one of its accounts) out of orq pick until turned on again";

/** `enabled = false` (or the string "false" that `orq set` writes) turns it off; anything else, or no key, is on. */
export const isOff = (v: unknown): boolean => v === false || v === "false";

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** An agent's account names: its `quota` list plus any [agents.<x>.accounts.<n>] table. */
export function accountsOf(a: Obj): string[] {
  const q = a.quota, names = new Set<string>(typeof q === "string" ? [q] : Array.isArray(q) ? q.filter((x): x is string => typeof x === "string") : []);
  if (isObj(a.accounts)) Object.keys(a.accounts).forEach((n) => names.add(n));
  return [...names];
}

export interface RosterEntry {
  name: string; agent: string; account?: string;
  state: "enabled" | "disabled" | "blocked";
  until?: number; reason?: string;
  /** The command that flips it: turns a disabled one on, unblocks a blocked one, turns an enabled one off. */
  command: string;
}

/** Every configured agent and account with its availability for `orq pick`. A disabled one is shown as disabled even when also blocked. */
export function roster(cfg: Obj, blocks: Record<string, { until: number; reason?: string }>): RosterEntry[] {
  const agents = isObj(cfg.agents) ? cfg.agents : {};
  const out: RosterEntry[] = [];
  const entry = (name: string, agent: string, account: string | undefined, off: boolean): RosterEntry => {
    const target = account ? `${agent} ${account}` : agent, b = blocks[name];
    if (off) return { name, agent, account, state: "disabled", command: `orq agent on ${target}` };
    if (b) return { name, agent, account, state: "blocked", until: b.until, ...(b.reason ? { reason: b.reason } : {}), command: `orq block -r ${name}` };
    return { name, agent, account, state: "enabled", command: `orq agent off ${target}` };
  };
  for (const [agent, a] of Object.entries(agents).sort(([x], [y]) => x.localeCompare(y))) {
    if (!isObj(a)) continue;
    out.push(entry(agent, agent, undefined, isOff(a.enabled)));
    const accs = isObj(a.accounts) ? a.accounts : {};
    for (const n of accountsOf(a)) out.push(entry(n, agent, n, isOff(isObj(accs[n]) ? (accs[n] as Obj).enabled : undefined)));
  }
  return out;
}

/** Writes `enabled = <on>` into the TOML section; throws if the result would not parse (e.g. the agent is an inline table). */
export function setEnabledToml(text: string, section: string, on: boolean): string {
  const next = setTomlLiteral(text, section, "enabled", String(on));
  try { parseToml(next); } catch (e) {
    throw new Error(m(`can't edit [${section}] safely (${(e as Error).message}); set enabled = ${on} there by hand`,
      `não dá para editar [${section}] com segurança (${(e as Error).message}); defina enabled = ${on} lá à mão`));
  }
  return next;
}

/** `orq agent off|on <agent> [<account>]`: writes the switch into the personal config. */
export function agentSwitch(argv: string[]): number {
  const [verb, agent, account, ...extra] = argv;
  if (!agent || extra.length) { console.error(USAGE); return 2; }
  const on = verb === "on";
  const cfg = loadConfig().cfg, agents = isObj(cfg.agents) ? cfg.agents : {}, a = agents[agent];
  if (!isObj(a)) {
    console.error(m(`unknown agent ${agent}; configured: ${Object.keys(agents).join(", ") || "none"}`,
      `agente desconhecido: ${agent}; configurados: ${Object.keys(agents).join(", ") || "nenhum"}`));
    return 2;
  }
  if (account && !accountsOf(a).includes(account)) {
    console.error(m(`${agent} has no account ${account}; its accounts: ${accountsOf(a).join(", ") || "none"}`,
      `${agent} não tem a conta ${account}; contas: ${accountsOf(a).join(", ") || "nenhuma"}`));
    return 2;
  }
  const section = account ? `agents.${agent}.accounts.${account}` : `agents.${agent}`, f = userConfigFile();
  const text = existsSync(f) ? readFileSync(f, "utf8") : "";
  if (f.endsWith(".json")) {
    const j = text.trim() ? JSON.parse(text) : {};
    let t = j;
    for (const k of section.split(".")) t = t[k] = isObj(t[k]) ? t[k] : {};
    t.enabled = on;
    writeAtomic(f, JSON.stringify(j, null, 2) + "\n");
  } else writeAtomic(f, setEnabledToml(text, section, on));
  const label = account ? `${agent} ${account}` : agent;
  console.log(on ? m(`${label} on: back in orq pick`, `${label} ligado: de volta ao orq pick`)
    : m(`${label} off: out of orq pick until \`orq agent on ${label}\``, `${label} desligado: fora do orq pick até \`orq agent on ${label}\``));
  // A workspace layer can still override the personal config.
  const now = loadConfig().cfg.agents as Obj | undefined, cur = isObj(now?.[agent]) ? now![agent] as Obj : {};
  const eff = account ? (isObj(cur.accounts) && isObj((cur.accounts as Obj)[account]) ? ((cur.accounts as Obj)[account] as Obj).enabled : undefined) : cur.enabled;
  if (isOff(eff) === on) console.error(m(`warning: the workspace config sets ${section}.enabled, which overrides this`,
    `aviso: o config do workspace define ${section}.enabled, que se sobrepõe a isto`));
  return 0;
}
