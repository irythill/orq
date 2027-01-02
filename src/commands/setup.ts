// orq setup — guided first configuration: detect agent CLIs, ask what the user knows, suggest roles (src/suggest.ts),
// and do what a fresh `npm i -g @irythill/orq` still needs (src/install.ts): skills for each configured harness, a
// conductor workspace.
//   orq setup                               interactive, in any terminal
//   orq setup --detect                      installed agent CLIs, as JSON (for a conductor driving the setup)
//   orq setup --answers <file|-> [--write]  proposal from answers JSON (see Answers in src/suggest.ts); --write saves it
//   orq setup --install                     no questions: what orq found, and the skills linked per configured harness
//   orq setup --workspace <dir> [--conductor <agent>]   .orquestra, ORQ.md map and conductor entry points
//   orq setup --check [-w <dir>]            read-only diagnostics: writes nothing, starts no agent
//   --preset economy|quality|single-agent
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { spawnSync } from "../spawn.js";
import { agentDef, agentDisplayName, missingBinary, onPath } from "../agents.js";
import { writeAtomic } from "../fsutil.js";
import { banner, infoLines } from "../banner.js";
import { resolveConductor, workerEnv } from "../conductor-id.js";
import { getPath, loadConfig, type Obj } from "../config.js";
import { capabilities, strategy, strategyText } from "../harness.js";
import { configuredHarnesses, environment, installSkills, prepareWorkspace, skillRoots } from "../install.js";
import { SKILLS, skillState } from "./instructions.js";
import { skillSupport } from "../skill-support.js";
import { detectHost } from "../terminal.js";
import { expand, userConfigFile } from "../paths.js";
import { setTomlString } from "../toml-set.js";
import { type Answers, type Plan, suggestRoles, toToml } from "../suggest.js";
import { CONDUCTORS } from "./conductor.js";

export const USAGE = `orq setup [--preset economy|quality|single-agent]   guided first configuration (roles, weights, memory)
orq setup --detect | --answers <file|-> [--write] | --install | --workspace <dir> [--conductor <agent>] | --check [-w <dir>]`;

/** Agent name → its CLI and a cheap headless smoke test. */
const CLIS: Record<string, { bin: string; test: string }> = {
  claude: { bin: "claude", test: 'claude -p "reply ok"' },
  codex: { bin: "codex", test: 'codex exec --skip-git-repo-check "reply ok"' },
  opencode: { bin: "opencode", test: 'opencode run "reply ok"' },
  antigravity: { bin: "agy", test: 'agy -p "reply ok"' },
  copilot: { bin: "copilot", test: 'copilot -p "reply ok" -s' },
};


export const detect = () => Object.keys(CLIS).filter((n) => onPath(CLIS[n].bin));

function write(toml: string): string {
  const f = userConfigFile();
  if (existsSync(f)) {
    const bak = `${f}.bak-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    copyFileSync(f, bak);
    console.log(`previous config saved as ${bak}`);
  }
  writeAtomic(f, toml);
  return f;
}

function show(a: Answers): string {
  const p = suggestRoles(a), toml = toToml(p);
  console.log(toml);
  return toml;
}

async function interactive(preset?: Answers["preset"]): Promise<number> {
  process.stdout.write(banner([...infoLines({}).slice(0, 3), "setup — let's build your orchestra"]));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // rl.question() loses lines that arrive before it is called again (piped answers can all land in one
  // chunk); queue every "line" ourselves instead so none are dropped between questions.
  const lines: string[] = [];
  let waiting: ((v: string | null) => void) | null = null, endedEmpty = false;
  rl.on("line", (line) => { if (waiting) { const w = waiting; waiting = null; w(line); } else lines.push(line); });
  rl.once("close", () => { endedEmpty = true; if (waiting) { const w = waiting; waiting = null; w(null); } });
  const nextLine = () => lines.length ? Promise.resolve(lines.shift() as string) :
    endedEmpty ? Promise.resolve(null) : new Promise<string | null>((res) => { waiting = res; });
  const ask = async (q: string, def = "") => {
    process.stdout.write(def ? `${q} [${def}] ` : `${q} `);
    const line = await nextLine();
    if (line === null) throw new Error("closed"); // Ctrl+D, empty stdin: cancel cleanly instead of hanging.
    return line.trim() || def;
  };
  const yes = async (q: string, def = "n") => /^[ysYS]/.test(await ask(`${q} (y/n)`, def));
  try {
    env();
    const found = detect();
    if (!found.length) {
      console.log("No agent CLI found (claude, codex, opencode, agy, copilot). Install one and run orq setup again.");
      return 1;
    }
    console.log(`Found: ${found.join(", ")}`);
    const agents: Answers["agents"] = {};
    for (const n of found) {
      if (await yes(`Smoke-test ${n}? (costs a few tokens)`)) {
        const r = spawnSync(CLIS[n].test, { shell: true, encoding: "utf8", timeout: 120_000, env: workerEnv(process.env, process.env.HERDR_PANE_ID) });
        const ok = r.status === 0;
        console.log(ok ? "  ok" : "  failed — probably not logged in");
        if (!ok && !(await yes(`Keep ${n} anyway?`))) continue;
      } else if (!(await yes(`Use ${n}?`, "y"))) continue;
      const plan = await ask(`${n} plan: free | small (Pro, Copilot Pro) | large (Max, high tiers) | payg`, "large");
      agents[n] = { plan: (["free", "small", "large", "payg"].includes(plan) ? plan : "large") as Plan };
    }
    const names = Object.keys(agents);
    if (!names.length) return 1;
    const trust = await ask(`Which do you trust most to write code? (${names.join(", ")}, or empty)`);
    if (agents[trust]) agents[trust].trust = true;
    const conductor = await ask(`Where will you talk to orq (the conductor)? (${names.join(", ")}, other)`, names.includes("claude") ? "claude" : names[0]);
    const parallel = Number(await ask("How many tasks do you usually run at once?", "2")) || 2;
    const ramGB = Number(await ask("RAM agents may use, in GB",
      String(Math.round(totalmem() / 2 ** 30)))) || 8;
    const toml = show({ agents, conductor, parallel, ramGB, preset });
    if (!(await yes(`Write this to ${userConfigFile()}?`, "y"))) {
      console.log("config not written — run orq setup again or orq setup --answers <file> --write");
      return 1;
    }
    console.log(`written: ${write(toml)}`);
    skills();
    const ws = await ask("Folder that groups your repos, for the conductor (empty = later: orq setup --workspace <dir>)");
    if (ws) workspace(ws, conductor);
    next(conductor);
    return 0;
  } catch (e) {
    if ((e as Error).message !== "closed") throw e;
    console.log("\n" + "setup cancelled — nothing was written");
    return 1;
  } finally { rl.close(); }
}

function env(): void {
  console.log("Environment");
  let cfg = {};
  try { cfg = loadConfig().cfg; } catch { /* a broken config is reported by orq config */ }
  for (const l of environment(cfg)) console.log(l);
}

/** Links orq's skills into each configured harness's documented folder; unsupported harnesses use generated playbooks.
 *  A config that fails to load installs nothing because the configured harnesses are unknown. */
function skills(): void {
  let cfg: Obj;
  try { cfg = loadConfig().cfg; } catch (e) {
    console.log(`Skills: config failed to load (${(e as Error).message}) — run \`orq config\` to see why; nothing installed`);
    return;
  }
  for (const agent of configuredHarnesses(cfg)) {
    const roots = skillRoots(agent);
    const name = agentDisplayName(cfg, agent);
    if (!roots.length) {
      console.log(`Skills for ${name}: no native skill folder — conductor instructions include the workflows`);
      continue;
    }
    console.log(agent === "claude"
      ? `Skills for ${name} (/issue, /orq-triage, /orq-status, /orq-setup)`
      : `Skills for ${name} (issue, orq-triage, orq-status, orq-setup)`);
    for (const l of installSkills(roots)) console.log(l);
  }
}

/** Describe an instruction file without touching disk: path, whether a harness discovers it, and whether it exists. */
function instructionFileLine(file: string, discoveredBy: string): string {
  return existsSync(file)
    ? `  ok      ${file} (${discoveredBy})`
    : `  missing ${file} (${discoveredBy}) — run `
      + "`orq setup --workspace <dir>` or `orq instructions <claude|agents> -w <dir>` to generate it";
}

/** Read-only setup diagnostics: never writes a file, never starts an agent. Reports the selected conductor; which
 *  instruction files that harness discovers and how; native skill install state per configured harness; the
 *  continuation strategy; the identity/event transport; and, per configured harness, three independent support
 *  levels (worker, conductor launch, unattended continuation) with remediation for anything unsupported. */
function check(ws: string): string[] {
  const out: string[] = [];
  let cfg: Obj = {}, cfgError: string | undefined;
  try { cfg = loadConfig(ws).cfg; } catch (e) { cfgError = (e as Error).message; }
  if (cfgError) out.push(`config failed to load (${cfgError}) — run \`orq config\` to see why; this report uses built-in defaults`);

  const conductor = String(getPath(cfg, "roles.conductor.agent") ?? detect()[0] ?? "claude");
  out.push(`Conductor: ${conductor}`);

  out.push("Instruction files");
  out.push(instructionFileLine(join(ws, ".orquestra-conductor.md"),
    "loaded directly by `orq conductor`"));
  if (conductor === "codex" || conductor === "opencode")
    out.push(instructionFileLine(join(ws, "AGENTS.md"),
      `${conductor}'s native AGENTS.md discovery, pointing at .orquestra-conductor.md`));
  else if (conductor === "claude")
    out.push(instructionFileLine(join(ws, "CLAUDE.md"),
      "Claude Code's native CLAUDE.md discovery, pointing at ORQ.md"));
  else out.push(`  ${conductor} has no documented native discovery file — point it at .orquestra-conductor.md yourself (its own system prompt or launch command)`);

  const remedies: string[] = [];
  out.push("Native skills (per configured harness)");
  for (const agent of configuredHarnesses(cfg)) {
    if (!skillSupport(agent).supported) {
      out.push(`  ${agent}: generic fallback — no documented skill folder; entry points are embedded in .orquestra-conductor.md`);
      continue;
    }
    const state = skillState(agent);
    let needsInstall = false;
    for (const skillName of SKILLS) {
      const status = state.installed.has(skillName) ? "ok" : state.stale.includes(skillName) ? "stale" : "missing";
      if (status !== "ok") needsInstall = true;
      out.push(`  ${agent}/${skillName}: ${status}`);
    }
    if (needsInstall) remedies.push(`  ${agent}: missing or stale native skills — run \`orq setup --install\` to link or refresh them.`);
  }

  const caps = capabilities(conductor, cfg, process.env), s = strategy(caps);
  out.push(`Continuation strategy: ${s}`);
  out.push(`  background=${caps.background} resume_on_completion=${caps.resumeOnCompletion} foreground_wait=${caps.foregroundWait} ` +
    `prompt_delivery=${caps.promptDelivery} foreground_timeout=${caps.foregroundTimeout}s`);
  for (const l of strategyText(conductor, caps).split("\n")) out.push(`  ${l}`);

  let host: string;
  try { host = detectHost(cfg); } catch (e) { host = (e as Error).message; }
  out.push(`Identity/event transport: ${host}`);
  out.push(`  HERDR_PANE_ID=${process.env.HERDR_PANE_ID ?? "-"} TMUX=${process.env.TMUX ? "set" : "-"} ` +
    `HERDR_ENV=${process.env.HERDR_ENV ?? "-"} ORQ_CONDUCTOR_ID=${process.env.ORQ_CONDUCTOR_ID ?? "-"}`);
  out.push(`  conductor id: ${resolveConductor(process.env, false).id || "none here (`orq conductor` gives its session one, or set ORQ_CONDUCTOR_ID)"}`);

  out.push("Support levels — worker / conductor launch / unattended continuation (per configured harness)");
  for (const agent of configuredHarnesses(cfg)) {
    let hasDef = true;
    try { agentDef(cfg, agent); } catch { hasDef = false; }
    const workerBinMissing = hasDef && Boolean(missingBinary(cfg, agent));
    const worker = !hasDef ? "no agent definition (agents.<agent>.run)"
      : workerBinMissing ? "binary missing" : "ok";
    const hasLaunch = Boolean(CONDUCTORS[agent] || getPath(cfg, `agents.${agent}.conductor.run`));
    const launchBinMissing = hasLaunch && Boolean(missingBinary(cfg, agent));
    const launch = !hasLaunch ? "no launch template (agents.<agent>.conductor.run)"
      : launchBinMissing ? "binary missing" : "ok";
    const unattended = strategy(capabilities(agent, cfg, process.env));
    out.push(`  ${agentDisplayName(cfg, agent)} (${agent}): worker=${worker} conductor-launch=${launch} unattended=${unattended}`);
    if (!hasDef) remedies.push(`  ${agent}: no agent definition — add agents.${agent}.run to the config (docs/configuration.md), or drop it from roles/agents if unused.`);
    if (workerBinMissing || launchBinMissing) remedies.push(`  ${agent}: its CLI is not on PATH — install it, or fix the command in agents.${agent}.run${launchBinMissing ? ` / agents.${agent}.conductor.run` : ""}.`);
    if (!hasLaunch) remedies.push(`  ${agent}: no conductor launch template — add agents.${agent}.conductor.run to the config, or pick a different conductor.`);
  }

  out.push("Unsupported capabilities");
  if (s === "manual") remedies.push(`  ${conductor} can neither wake up on a background task nor hold a foreground wait: after dispatching it must tell the user it will not continue by itself. ` +
    `If you have verified real support in this harness, override agents.${conductor}.conductor.capabilities.foreground_wait (docs/conductor-continuation.md).`);
  else if (s === "foreground-loop") remedies.push(`  ${conductor} is not woken up when a background task finishes (resume_on_completion); it stays in an active \`orq wait --timeout\` loop instead of ending its turn. ` +
    `If you have verified real support in this harness, override agents.${conductor}.conductor.capabilities.resume_on_completion (docs/conductor-continuation.md).`);
  if (!caps.promptDelivery && host !== "herdr") remedies.push(`  nothing outside the harness can type a prompt into ${conductor}'s session here (not herdr): the user resumes it by messaging it directly once a wait has returned.`);
  if (host === "plain") remedies.push(`  terminal transport is plain (no herdr or tmux detected): child agents run fully in the background with output only in <state dir>/agents/<run>.log, not in their own tab/window. Install herdr or run inside tmux for one tab/window per child.`);
  out.push(...(remedies.length ? remedies : ["  none — every capability this conductor needs is covered"]));

  return out;
}

/** Prepare a workspace with the selected harness's discoverable instruction entry points. */
function workspace(dir: string, conductor?: string): void {
  let c = conductor;
  if (!c) { try { c = getPath(loadConfig(expand(dir)).cfg, "roles.conductor.agent") as string | undefined; } catch { /* none */ } }
  c ??= detect()[0] ?? "claude";
  const d = expand(dir); // typed at the prompt: ~ is not expanded by any shell
  console.log(`Workspace ${d}`);
  for (const l of prepareWorkspace(d, c === "claude" ? "claude" : "agents", undefined, c)) console.log(l);
  if (c !== "agents") {
    const toml = join(d, ".orq", "workspace.toml"), json = join(d, ".orq", "workspace.json");
    const file = existsSync(toml) || !existsSync(json) ? toml : json;
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (file.endsWith(".json")) {
      const cfg = text ? JSON.parse(text) : {};
      cfg.roles = { ...cfg.roles, conductor: { ...cfg.roles?.conductor, agent: c } };
      writeAtomic(file, JSON.stringify(cfg, null, 2) + "\n");
    } else writeAtomic(file, setTomlString(text, "roles.conductor", "agent", c));
  }
}

const next = (conductor: string) => console.log(`Next: \`orq issue new "First task"\`, then \`orq conductor\`, then ${conductor === "claude" ? "enter \`/issue <ID>\`" : "follow the issue playbook in .orquestra-conductor.md"}.
Board: orq board · quota: orq quota · completion: orq completion <shell>`);

export async function setup(argv: string[]): Promise<number> {
  let preset: Answers["preset"], answers: string | undefined, doWrite = false, ws: string | undefined, conductor: string | undefined;
  let install = false, doCheck = false, checkWs = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--detect") { console.log(JSON.stringify(detect())); return 0; }
    if (a === "--preset") preset = argv[++i] as Answers["preset"];
    else if (a === "--answers") answers = argv[++i];
    else if (a === "--write") doWrite = true;
    else if (a === "--install") install = true;
    else if (a === "--check") doCheck = true;
    else if (a === "--workspace" && argv[i + 1]) ws = argv[++i];
    else if (a === "--conductor" && argv[i + 1]) conductor = argv[++i];
    else if (a === "-w" && argv[i + 1]) checkWs = argv[++i];
    else { console.error(USAGE); return 2; }
  }
  if (doCheck) { for (const l of check(checkWs)) console.log(l); return 0; }
  if (install || ws) {
    if (install) { env(); skills(); }
    if (ws) workspace(ws, conductor);
    return 0;
  }
  if (!answers) return interactive(preset);
  const a = JSON.parse(readFileSync(answers === "-" ? 0 : answers, "utf8")) as Answers;
  const toml = show({ ...a, preset: preset ?? a.preset });
  if (doWrite) console.error(`written: ${write(toml)}`);
  return 0;
}
