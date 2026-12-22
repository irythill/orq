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
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { agentDef, agentDisplayName, missingBinary, onPath } from "../agents.js";
import { writeAtomic } from "../fsutil.js";
import { banner, infoLines } from "../banner.js";
import { getPath, loadConfig, type Obj } from "../config.js";
import { capabilities, strategy, strategyText } from "../harness.js";
import { m } from "../i18n.js";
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
    console.log(m(`previous config saved as ${bak}`, `config anterior salvo em ${bak}`));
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
  process.stdout.write(banner([...infoLines({}).slice(0, 3), m("setup — let's build your orchestra", "setup — vamos montar sua orquestra")]));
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
      console.log(m("No agent CLI found (claude, codex, opencode, agy, copilot). Install one and run orq setup again.",
        "Nenhuma CLI de agente encontrada (claude, codex, opencode, agy, copilot). Instale uma e rode orq setup de novo."));
      return 1;
    }
    console.log(m(`Found: ${found.join(", ")}`, `Encontrados: ${found.join(", ")}`));
    const agents: Answers["agents"] = {};
    for (const n of found) {
      if (await yes(m(`Smoke-test ${n}? (costs a few tokens)`, `Testar ${n}? (gasta alguns tokens)`))) {
        const r = spawnSync(CLIS[n].test, { shell: true, encoding: "utf8", timeout: 120_000 });
        const ok = r.status === 0;
        console.log(ok ? "  ok" : m("  failed — probably not logged in", "  falhou — provavelmente sem login"));
        if (!ok && !(await yes(m(`Keep ${n} anyway?`, `Manter ${n} mesmo assim?`)))) continue;
      } else if (!(await yes(m(`Use ${n}?`, `Usar ${n}?`), "y"))) continue;
      const plan = await ask(m(`${n} plan: free | small (Pro, Copilot Pro) | large (Max, high tiers) | payg`,
        `Plano do ${n}: free | small (Pro, Copilot Pro) | large (Max, planos altos) | payg (pague-por-uso)`), "large");
      agents[n] = { plan: (["free", "small", "large", "payg"].includes(plan) ? plan : "large") as Plan };
    }
    const names = Object.keys(agents);
    if (!names.length) return 1;
    const trust = await ask(m(`Which do you trust most to write code? (${names.join(", ")}, or empty)`,
      `Em qual você mais confia para escrever código? (${names.join(", ")}, ou vazio)`));
    if (agents[trust]) agents[trust].trust = true;
    const conductor = await ask(m(`Where will you talk to orq (the conductor)? (${names.join(", ")}, other)`,
      `Onde você vai conversar com o orq (o conductor)? (${names.join(", ")}, other)`), names.includes("claude") ? "claude" : names[0]);
    const parallel = Number(await ask(m("How many tasks do you usually run at once?", "Quantas tarefas você costuma rodar ao mesmo tempo?"), "2")) || 2;
    const ramGB = Number(await ask(m("RAM agents may use, in GB", "RAM que os agentes podem usar, em GB"),
      String(Math.round(totalmem() / 2 ** 30)))) || 8;
    const toml = show({ agents, conductor, parallel, ramGB, preset });
    if (!(await yes(m(`Write this to ${userConfigFile()}?`, `Gravar em ${userConfigFile()}?`), "y"))) {
      console.log(m("config not written — run orq setup again or orq setup --answers <file> --write",
        "config não gravado — rode orq setup de novo ou orq setup --answers <arquivo> --write"));
      return 1;
    }
    console.log(m(`written: ${write(toml)}`, `gravado: ${write(toml)}`));
    skills();
    const ws = await ask(m("Folder that groups your repos, for the conductor (empty = later: orq setup --workspace <dir>)",
      "Pasta que agrupa seus repos, para o conductor (vazio = depois: orq setup --workspace <pasta>)"));
    if (ws) workspace(ws, conductor);
    next(conductor);
    return 0;
  } catch (e) {
    if ((e as Error).message !== "closed") throw e;
    console.log("\n" + m("setup cancelled — nothing was written", "setup cancelado — nada foi gravado"));
    return 1;
  } finally { rl.close(); }
}

function env(): void {
  console.log(m("Environment", "Ambiente"));
  let cfg = {};
  try { cfg = loadConfig().cfg; } catch { /* a broken config is reported by orq config */ }
  for (const l of environment(cfg)) console.log(l);
}

/** Links orq's skills into each configured harness's documented folder; unsupported harnesses use generated playbooks.
 *  A config that fails to load installs nothing because the configured harnesses are unknown. */
function skills(): void {
  let cfg: Obj;
  try { cfg = loadConfig().cfg; } catch (e) {
    console.log(m(`Skills: config failed to load (${(e as Error).message}) — run \`orq config\` to see why; nothing installed`,
      `Skills: falha ao carregar o config (${(e as Error).message}) — rode \`orq config\` para ver por quê; nada instalado`));
    return;
  }
  for (const agent of configuredHarnesses(cfg)) {
    const roots = skillRoots(agent);
    const name = agentDisplayName(cfg, agent);
    if (!roots.length) {
      console.log(m(`Skills for ${name}: no native skill folder — conductor instructions include the workflows`,
        `Skills do ${name}: sem pasta de skills nativas — as instruções do conductor incluem os fluxos`));
      continue;
    }
    console.log(agent === "claude"
      ? m(`Skills for ${name} (/issue, /orq-status, /orq-setup)`, `Skills do ${name} (/issue, /orq-status, /orq-setup)`)
      : m(`Skills for ${name} (issue, orq-status, orq-setup)`, `Skills do ${name} (issue, orq-status, orq-setup)`));
    for (const l of installSkills(roots)) console.log(l);
  }
}

/** Describe an instruction file without touching disk: path, whether a harness discovers it, and whether it exists. */
function instructionFileLine(file: string, discoveredBy: string): string {
  return existsSync(file)
    ? m(`  ok      ${file} (${discoveredBy})`, `  ok      ${file} (${discoveredBy})`)
    : m(`  missing ${file} (${discoveredBy}) — run `
      + "`orq setup --workspace <dir>` or `orq instructions <claude|agents> -w <dir>` to generate it",
      `  falta   ${file} (${discoveredBy}) — rode `
      + "`orq setup --workspace <pasta>` ou `orq instructions <claude|agents> -w <pasta>` para gerá-lo");
}

/** Read-only setup diagnostics: never writes a file, never starts an agent. Reports the selected conductor; which
 *  instruction files that harness discovers and how; native skill install state per configured harness; the
 *  continuation strategy; the identity/event transport; and, per configured harness, three independent support
 *  levels (worker, conductor launch, unattended continuation) with remediation for anything unsupported. */
function check(ws: string): string[] {
  const out: string[] = [];
  let cfg: Obj = {}, cfgError: string | undefined;
  try { cfg = loadConfig(ws).cfg; } catch (e) { cfgError = (e as Error).message; }
  if (cfgError) out.push(m(`config failed to load (${cfgError}) — run \`orq config\` to see why; this report uses built-in defaults`,
    `falha ao carregar o config (${cfgError}) — rode \`orq config\` para ver por quê; este relatório usa os padrões embutidos`));

  const conductor = String(getPath(cfg, "roles.conductor.agent") ?? detect()[0] ?? "claude");
  out.push(m(`Conductor: ${conductor}`, `Conductor: ${conductor}`));

  out.push(m("Instruction files", "Arquivos de instrução"));
  out.push(instructionFileLine(join(ws, ".orquestra-conductor.md"),
    m("loaded directly by `orq conductor`", "carregado diretamente por `orq conductor`")));
  if (conductor === "codex" || conductor === "opencode")
    out.push(instructionFileLine(join(ws, "AGENTS.md"),
      m(`${conductor}'s native AGENTS.md discovery, pointing at .orquestra-conductor.md`,
        `descoberta nativa do AGENTS.md do ${conductor}, apontando para .orquestra-conductor.md`)));
  else if (conductor === "claude")
    out.push(instructionFileLine(join(ws, "CLAUDE.md"),
      m("Claude Code's native CLAUDE.md discovery, pointing at ORQ.md", "descoberta nativa do CLAUDE.md do Claude Code, apontando para ORQ.md")));
  else out.push(m(`  ${conductor} has no documented native discovery file — point it at .orquestra-conductor.md yourself (its own system prompt or launch command)`,
    `  ${conductor} não tem arquivo de descoberta nativo documentado — aponte-o para .orquestra-conductor.md você mesmo (no system prompt ou comando de início dele)`));

  const remedies: string[] = [];
  out.push(m("Native skills (per configured harness)", "Skills nativas (por harness configurado)"));
  for (const agent of configuredHarnesses(cfg)) {
    if (!skillSupport(agent).supported) {
      out.push(m(`  ${agent}: generic fallback — no documented skill folder; entry points are embedded in .orquestra-conductor.md`,
        `  ${agent}: fallback genérico — sem pasta de skills documentada; os pontos de entrada ficam incorporados no .orquestra-conductor.md`));
      continue;
    }
    const state = skillState(agent);
    let needsInstall = false;
    for (const skillName of SKILLS) {
      const status = state.installed.has(skillName) ? "ok" : state.stale.includes(skillName) ? "stale" : "missing";
      if (status !== "ok") needsInstall = true;
      out.push(`  ${agent}/${skillName}: ${status}`);
    }
    if (needsInstall) remedies.push(m(`  ${agent}: missing or stale native skills — run \`orq setup --install\` to link or refresh them.`,
      `  ${agent}: skills nativas faltando ou desatualizadas — rode \`orq setup --install\` para linká-las ou atualizá-las.`));
  }

  const caps = capabilities(conductor, cfg, process.env), s = strategy(caps);
  out.push(m(`Continuation strategy: ${s}`, `Estratégia de continuação: ${s}`));
  out.push(`  background=${caps.background} resume_on_completion=${caps.resumeOnCompletion} foreground_wait=${caps.foregroundWait} ` +
    `prompt_delivery=${caps.promptDelivery} foreground_timeout=${caps.foregroundTimeout}s`);
  for (const l of strategyText(conductor, caps).split("\n")) out.push(`  ${l}`);

  let host: string;
  try { host = detectHost(cfg); } catch (e) { host = (e as Error).message; }
  out.push(m(`Identity/event transport: ${host}`, `Transporte de identidade/evento: ${host}`));
  out.push(`  HERDR_PANE_ID=${process.env.HERDR_PANE_ID ?? "-"} TMUX=${process.env.TMUX ? "set" : "-"} ` +
    `HERDR_ENV=${process.env.HERDR_ENV ?? "-"} ORQ_CONDUCTOR_ID=${process.env.ORQ_CONDUCTOR_ID ?? "-"}`);

  out.push(m("Support levels — worker / conductor launch / unattended continuation (per configured harness)",
    "Níveis de suporte — worker / início como conductor / continuação sem intervenção (por harness configurado)"));
  for (const agent of configuredHarnesses(cfg)) {
    let hasDef = true;
    try { agentDef(cfg, agent); } catch { hasDef = false; }
    const workerBinMissing = hasDef && Boolean(missingBinary(cfg, agent));
    const worker = !hasDef ? m("no agent definition (agents.<agent>.run)", "sem definição de agente (agents.<agent>.run)")
      : workerBinMissing ? m("binary missing", "binário ausente") : "ok";
    const hasLaunch = Boolean(CONDUCTORS[agent] || getPath(cfg, `agents.${agent}.conductor.run`));
    const launchBinMissing = hasLaunch && Boolean(missingBinary(cfg, agent));
    const launch = !hasLaunch ? m("no launch template (agents.<agent>.conductor.run)", "sem modelo de início (agents.<agent>.conductor.run)")
      : launchBinMissing ? m("binary missing", "binário ausente") : "ok";
    const unattended = strategy(capabilities(agent, cfg, process.env));
    out.push(`  ${agentDisplayName(cfg, agent)} (${agent}): worker=${worker} conductor-launch=${launch} unattended=${unattended}`);
    if (!hasDef) remedies.push(m(`  ${agent}: no agent definition — add agents.${agent}.run to the config (docs/configuration.md), or drop it from roles/agents if unused.`,
      `  ${agent}: sem definição de agente — adicione agents.${agent}.run ao config (docs/configuration.md), ou remova-o de roles/agents se não for usado.`));
    if (workerBinMissing || launchBinMissing) remedies.push(m(
      `  ${agent}: its CLI is not on PATH — install it, or fix the command in agents.${agent}.run${launchBinMissing ? ` / agents.${agent}.conductor.run` : ""}.`,
      `  ${agent}: a CLI dele não está no PATH — instale-a, ou corrija o comando em agents.${agent}.run${launchBinMissing ? ` / agents.${agent}.conductor.run` : ""}.`));
    if (!hasLaunch) remedies.push(m(`  ${agent}: no conductor launch template — add agents.${agent}.conductor.run to the config, or pick a different conductor.`,
      `  ${agent}: sem modelo de início como conductor — adicione agents.${agent}.conductor.run ao config, ou escolha outro conductor.`));
  }

  out.push(m("Unsupported capabilities", "Capacidades não suportadas"));
  if (s === "manual") remedies.push(m(
    `  ${conductor} can neither wake up on a background task nor hold a foreground wait: after dispatching it must tell the user it will not continue by itself. ` +
    `If you have verified real support in this harness, override agents.${conductor}.conductor.capabilities.foreground_wait (docs/conductor-continuation.md).`,
    `  o ${conductor} não consegue nem acordar numa tarefa em background nem manter uma espera em foreground: depois de despachar, ele precisa avisar que não vai continuar sozinho. ` +
    `Se você verificou suporte real nesse harness, sobrescreva agents.${conductor}.conductor.capabilities.foreground_wait (docs/conductor-continuation.md).`));
  else if (s === "foreground-loop") remedies.push(m(
    `  ${conductor} is not woken up when a background task finishes (resume_on_completion); it stays in an active \`orq wait --timeout\` loop instead of ending its turn. ` +
    `If you have verified real support in this harness, override agents.${conductor}.conductor.capabilities.resume_on_completion (docs/conductor-continuation.md).`,
    `  o ${conductor} não é acordado quando uma tarefa em background termina (resume_on_completion); ele fica num loop ativo de \`orq wait --timeout\` em vez de encerrar o turno. ` +
    `Se você verificou suporte real nesse harness, sobrescreva agents.${conductor}.conductor.capabilities.resume_on_completion (docs/conductor-continuation.md).`));
  if (!caps.promptDelivery && host !== "herdr") remedies.push(m(
    `  nothing outside the harness can type a prompt into ${conductor}'s session here (not herdr): the user resumes it by messaging it directly once a wait has returned.`,
    `  nada fora do harness consegue digitar um prompt na sessão do ${conductor} aqui (não é herdr): o usuário o retoma enviando uma mensagem diretamente assim que uma espera retornar.`));
  if (host === "plain") remedies.push(m(
    `  terminal transport is plain (no herdr or tmux detected): child agents run fully in the background with output only in <state dir>/agents/<run>.log, not in their own tab/window. Install herdr or run inside tmux for one tab/window per child.`,
    `  o transporte de terminal é plain (sem herdr ou tmux detectado): os agentes filhos rodam totalmente em background, com saída só em <diretório de estado>/agents/<run>.log, sem aba/janela própria. Instale o herdr ou rode dentro do tmux para ter uma aba/janela por filho.`));
  out.push(...(remedies.length ? remedies : [m("  none — every capability this conductor needs is covered", "  nenhuma — toda capacidade que esse conductor precisa está coberta")]));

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

const next = (conductor: string) => console.log(m(`Next: \`orq issue new "First task"\`, then \`orq conductor\`, then ${conductor === "claude" ? "enter \`/issue <ID>\`" : "follow the issue playbook in .orquestra-conductor.md"}.
Board: orq board · quota: orq quota · completion: orq completion <shell>`,
`Próximo: \`orq issue new "Primeira tarefa"\`, depois \`orq conductor\`, depois ${conductor === "claude" ? "digite \`/issue <ID>\`" : "siga o manual de issues em .orquestra-conductor.md"}.
Painel: orq board · cota: orq quota · autocompletar: orq completion <shell>`));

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
  if (doWrite) console.error(m(`written: ${write(toml)}`, `gravado: ${write(toml)}`));
  return 0;
}
