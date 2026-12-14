// orq rounds <ID> [-w <workspace>] [--json]   per-issue round metrics from .orquestra/<ID>/ (src/rounds.ts), no LLM
// orq rounds <ID> --diagnose [-w <workspace>]  warn/stop only: a cheap read only "watchdog" agent (another vendor than the
//   implementer when known) diagnoses why the rounds don't converge → .orquestra/<ID>/diagnosis-<rounds>.md (advisory)
// orq rounds <ID> --invalid <review> [<n>...] [--why <text>]  marks findings of review-<...>.out.md or review2-<...>.out.md wrong
//   (orq stats counts them against the reviewer); without numbers, lists that review's findings with their numbers
// orq rounds <ID> --severity <review> <n> <severity> [--why <text>]  overrides one finding's effective severity; without n, lists findings
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPath, loadConfig } from "../config.js";
import { buildPrompt, evidence, latestDiagnosis, recommendation } from "../diagnose.js";
import { m } from "../i18n.js";
import { expand } from "../paths.js";
import { collectRounds, roundFoldersForWorktree, type FrontState, mark, markInvalid, markSeverity, normalizeSeverity, readInvalid, readSeverity, type Metrics, parseFindings, type Reason } from "../rounds.js";
import { findArchivedIssue } from "../stats.js";
import { alive } from "../lock.js";
import { wait } from "./wait.js";

export const USAGE = `orq rounds <ID|worktree-path> [-w <workspace>] [--json]   rounds vs max_rounds, time per round, repeated findings, alert level
orq rounds <ID> --diagnose [-w <workspace>]   on warn/stop: an independent cheap agent diagnoses why rounds don't converge (advisory; needed for orq agent -R -F)
orq rounds <ID> --invalid <review> [<n>...] [--why <text>] [-w <workspace>]   mark a review's findings wrong (counts against the reviewer); no <n>: list them
orq rounds <ID> --severity <review> <n> <severity> [--why <text>] [-w <workspace>]   override one finding's severity; no <n>: list findings`;

export const WATCHDOG_TIMEOUT = 900; // seconds `orq rounds --diagnose` waits for the agent
const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

const dur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`);

const why = (r: Reason) => ({
  over_max: m(`rounds ${r.n} > max_rounds ${r.max}`, `rodadas ${r.n} > max_rounds ${r.max}`),
  at_max: m(`rounds ${r.n} = max_rounds ${r.max}`, `rodadas ${r.n} = max_rounds ${r.max}`),
  same_finding: m(`same finding in ${r.n} reviews`, `mesmo achado em ${r.n} revisões`),
  repeated: m(`${r.n} repeated finding(s)`, `${r.n} achado(s) repetido(s)`),
  fresh: m(`new heavy findings in fix rounds ${r.rounds?.join(", ")}: split the issue`, `achados graves novos nas rodadas ${r.rounds?.join(", ")}: divida a issue`),
  slow: m(`round ${r.rounds?.join(", ")} much slower than the others`, `rodada ${r.rounds?.join(", ")} bem mais lenta que as outras`),
})[r.code];

const state = (s: FrontState) => ({ open: m("open", "aberta"), merged: m("merged", "mergeada"), superseded: m("superseded by a newer front", "substituída por uma frente mais nova") })[s];

export async function rounds(argv: string[]): Promise<number> {
  let ws: string | undefined, id: string | undefined, json = false, diagnose = false, invalid: string | undefined, severityReview: string | undefined, severityNumber: number | undefined, severityValue: string | undefined, note = "";
  const nums: number[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-w") { if (!argv[i + 1]) { console.error(USAGE); return 2; } ws = expand(argv[++i]); }
    else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--diagnose") diagnose = true;
    else if (argv[i] === "--invalid" && argv[i + 1] && !argv[i + 1].startsWith("-")) invalid = argv[++i].replace(/\.out\.md$/, "").replace(/^.*[\\/]/, "");
    else if (argv[i] === "--severity" && argv[i + 1] && !argv[i + 1].startsWith("-")) severityReview = argv[++i].replace(/\.out\.md$/, "").replace(/^.*[\\/]/, "");
    else if (argv[i] === "--why" && argv[i + 1] !== undefined) note = argv[++i];
    else if (invalid && /^\d+$/.test(argv[i])) nums.push(Number(argv[i]));
    else if (severityReview && severityNumber === undefined && /^\d+$/.test(argv[i])) severityNumber = Number(argv[i]);
    else if (severityReview && severityNumber !== undefined && severityValue === undefined) severityValue = argv[i];
    else if (!id && !argv[i].startsWith("-")) id = argv[i];
    else { console.error(USAGE); return 2; }
  }
  if (!id || (diagnose && (invalid || severityReview)) || (invalid && severityReview)) { console.error(USAGE); return 2; }
  ws ??= (getPath(loadConfig().cfg, "_workspace") as string | null) ?? process.cwd();
  if (invalid) return invalidate(join(ws, ".orquestra", id), invalid, nums, note);
  if (severityReview) return setSeverity(join(ws, ".orquestra", id), severityReview, severityNumber, severityValue, note);
  const { cfg } = loadConfig(ws); // the workspace's own policy.max_rounds
  const max = Number(getPath(cfg, "policy.max_rounds") ?? 2);
  const inputPath = existsSync(resolve(id)) ? resolve(id) : undefined;
  const folders = inputPath ? roundFoldersForWorktree(ws, inputPath) : [];
  if (inputPath && folders.length) {
    if (diagnose) { console.error(m("--diagnose needs an issue ID", "--diagnose precisa do ID da issue")); return 2; }
    const runs = folders.map((dir) => ({ folder: dir.slice(join(ws, ".orquestra").length + 1), metrics: collectRounds(ws, id, max, true, dir) })).filter((x) => x.metrics);
    if (json) { console.log(JSON.stringify({ worktree: inputPath, outputs: runs }, null, 2)); return 0; }
    for (const run of runs) {
      const x = run.metrics!;
      console.log(`${run.folder}  ${mark(x)}  ${m("alert", "alerta")}: ${x.level}`);
      console.log(m(`rounds ${x.rounds} of max ${x.max}`, `rodadas ${x.rounds} de no máx. ${x.max}`));
      for (const f of x.fronts ?? []) console.log(`  ${f.name}  r${f.rounds}/${x.max}  ${state(f.state)}${f.fresh ? `  fresh=${f.fresh}` : ""}`);
    }
    return 0;
  }
  const x = collectRounds(ws, id, max, true);
  if (!x) {
    const archived = findArchivedIssue(ws, id);
    console.error(archived
      ? m(`${id} is archived; restore it first: orq gc --restore ${archived}`, `${id} está arquivada; restaure primeiro: orq gc --restore ${archived}`)
      : m(`no rounds recorded for ${id} in ${ws}/.orquestra`, `nenhuma rodada registrada para ${id} em ${ws}/.orquestra`));
    return 1;
  }
  if (diagnose) return diagnoseIssue(ws, id, x);
  if (json) { console.log(JSON.stringify(x, null, 2)); return 0; }
  console.log(`${id}  ${mark(x)}  ${m("alert", "alerta")}: ${x.level}${x.reasons.length ? ` (${x.reasons.map(why).join("; ")})` : ""}`);
  const sevName: Record<string, string> = { blocker: m("blocker", "bloqueante"), critical: m("critical", "crítico"), major: m("major", "importante"), minor: m("minor", "menor"), suggestion: m("suggestion", "sugestão"), nit: "nit" };
  const counts = Object.entries(x.bySeverity).sort(([a], [b]) => a.localeCompare(b)).map(([s, n]) => `${n} ${sevName[s] ?? s}`).join(", ") || m("0 findings", "0 achados");
  console.log(m(`rounds ${x.rounds} of max ${x.max}; total time ${dur(x.secs)}; ${x.findings} finding(s) across reviews: ${counts}${x.invalid ? ` (${x.invalid} invalid)` : ""}`,
    `rodadas ${x.rounds} de no máx. ${x.max}; tempo total ${dur(x.secs)}; ${x.findings} achado(s) nas revisões: ${counts}${x.invalid ? ` (${x.invalid} inválido(s))` : ""}`));
  if (x.followups) console.log(m("follow-ups (only review counts): ", "follow-ups (só review conta): ") + Object.entries(x.followups).map(([k, n]) => `${k} ${n}`).join(", "));
  if (x.design?.length) {
    console.log(m("design rubric (per reviewer and model):", "rubrica de design (por revisor e modelo):"));
    for (const d of x.design) console.log(`  ${d.agent} / ${d.model}: ${d.reviews} ${m("reviews", "revisões")}, ${d.findings} ${m("findings", "achados")} (${d.perReview}/review; ${d.per100Lines ?? "-"}/100 ${m("changed lines", "linhas alteradas")}), `
      + `${m("accepted", "aceitos")} ${d.acceptanceRate === null ? "-" : `${d.acceptanceRate}%`} (${d.accepted}/${d.accepted + d.ignored}), `
      + `${m("invalid", "inválidos")} ${d.invalidRate === null ? "-" : `${d.invalidRate}%`} (${d.invalid}), ${m("add/remove", "adicionar/remover")} ${d.add}/${d.remove}, `
      + `${m("extra rounds", "rodadas extras")} ${d.extraRounds}`);
  }
  if (x.fronts?.length) console.log(m("fronts (only open ones count):", "frentes (só as abertas contam):"));
  for (const f of x.fronts ?? []) console.log(`  ${f.name}  r${f.rounds}/${x.max}  ${state(f.state)}${f.fresh ? `  fresh=${f.fresh}` : ""}${Object.keys(f.followups).length ? `  (${Object.entries(f.followups).map(([k, n]) => `${k} ${n}`).join(", ")})` : ""}`);
  for (const r of x.perRound) console.log(`  ${r.round === 0 ? m("impl + review", "impl + revisão") : m(`fix ${r.round} + review`, `fix ${r.round} + revisão`)}: ${dur(r.secs)}`);
  if (x.repeats.length) console.log(m("repeated findings:", "achados repetidos:"));
  for (const r of x.repeats) console.log(`  [${m("rounds", "rodadas")} ${r.rounds.join(",")}] ${r.title.slice(0, 100)}`);
  const d = latestDiagnosis(join(ws, ".orquestra", id));
  if (d) console.log(`${m("diagnosis", "diagnóstico")} ${d.n}: ${d.line ?? m("(no RECOMMENDATION line)", "(sem linha RECOMMENDATION)")}`);
  return 0;
}

/** --invalid: mark findings of one review wrong, or list them (numbered as the marks count them) when no number is given. */
function invalidate(dir: string, review: string, nums: number[], why: string): number {
  const file = join(dir, `${review}.out.md`);
  if (!existsSync(file)) { console.error(m(`no review answer ${file}`, `sem resposta de revisão ${file}`)); return 1; }
  if (!nums.length) {
    const fs = parseFindings(readFileSync(file, "utf8"), 0);
    if (!fs.length) console.log(m(`${review}: no tagged findings`, `${review}: nenhum achado marcado`));
    const invalid = readInvalid(dir).get(review) ?? new Set<number>(), overrides = readSeverity(dir).get(review) ?? new Map<number, string>();
    fs.forEach((f, i) => console.log(`${i + 1}. ${findingLabel(f.severity, overrides.get(i + 1), invalid.has(i + 1), f.design, f.designAction)} ${f.title.slice(0, 120)}`));
    return 0;
  }
  try {
    for (const [i, f] of markInvalid(dir, review, nums, why).entries()) console.log(`${m("invalid", "inválido")}: ${review} ${nums[i]}. [${f.severity}] ${f.title.slice(0, 120)}`);
    return 0;
  } catch (e) { console.error((e as Error).message); return 2; }
}

/** --severity: override one finding, or list a review's effective severities when no number is given. */
function setSeverity(dir: string, review: string, n: number | undefined, raw: string | undefined, why: string): number {
  const file = join(dir, `${review}.out.md`);
  if (!existsSync(file)) { console.error(m(`no review answer ${file}`, `sem resposta de revisão ${file}`)); return 1; }
  const fs = parseFindings(readFileSync(file, "utf8"), 0), invalid = readInvalid(dir).get(review) ?? new Set<number>(), overrides = readSeverity(dir).get(review) ?? new Map<number, string>();
  if (n === undefined) {
    if (fs.length === 0) console.log(m(`${review}: no tagged findings`, `${review}: nenhum achado marcado`));
    fs.forEach((f, i) => console.log(`${i + 1}. ${findingLabel(f.severity, overrides.get(i + 1), invalid.has(i + 1), f.design, f.designAction)} ${f.title.slice(0, 120)}`));
    return 0;
  }
  if (!raw || !normalizeSeverity(raw)) { console.error(raw ? `unknown severity: ${raw}` : USAGE); return 2; }
  try {
    const f = markSeverity(dir, review, n, raw, why);
    console.log(`${review} ${n}. ${findingLabel(fs[n - 1]?.severity ?? f.severity, f.severity, invalid.has(n), fs[n - 1]?.design, fs[n - 1]?.designAction)} ${f.title.slice(0, 120)}`);
    return 0;
  } catch (e) { console.error((e as Error).message); return 2; }
}

const findingLabel = (original: string, override: string | undefined, invalid: boolean, design = false, action?: "add" | "remove") => {
  const source = design ? `design${action ? `:${action}` : ""}` : original;
  return invalid ? (design ? `[invalid ← ${source}]` : "[invalid]")
    : override && override !== original ? `[${override} ← ${source}]` : `[${design ? source : override ?? original}]`;
};

const orq = (...a: string[]) => spawnSync(process.execPath, [CLI, ...a], { encoding: "utf8" });

/** --diagnose: pick a watchdog, run it read only on the evidence, keep its answer as diagnosis-<rounds>.md. */
async function diagnoseIssue(ws: string, id: string, x: Metrics): Promise<number> {
  if (x.level === "ok") { console.log(m(`${id}: level is ok, no diagnosis needed`, `${id}: nível ok, não precisa de diagnóstico`)); return 0; }
  const dir = join(ws, ".orquestra", id), prefix = join(dir, `watchdog-${x.rounds}-${Date.now()}`), out = join(dir, `diagnosis-${x.rounds}.md`);
  // The implementer, when known (impl-<repo>.pick saved by the playbook): the watchdog must be another vendor.
  const pickOf = (re: RegExp) => readdirSync(dir).filter((n) => re.test(n))
    .map((n) => /(?:^|\s)-a (\S+)/.exec(readFileSync(join(dir, n), "utf8"))?.[1]).filter((x): x is string => Boolean(x));
  const implPick = pickOf(/^impl-.+\.pick$/)[0];
  // The reviewers' picks: the diagnosis judges their loop too, so the watchdog is someone else when it can be.
  const reviewers = [...new Set(pickOf(/^review2?-.+\.pick$/))];
  // A watchdog still running for this issue (a previous --diagnose that timed out or was interrupted): don't start another.
  for (const n of readdirSync(dir).filter((f) => /^watchdog-.+\.pid$/.test(f))) {
    const pid = Number(readFileSync(join(dir, n), "utf8"));
    if (pid && alive(pid)) { console.error(m(`a watchdog for ${id} is still running (${n}, pid ${pid}); wait for it or stop it first`, `um watchdog de ${id} ainda está rodando (${n}, pid ${pid}); espere ou encerre antes`)); return 1; }
  }
  const ev = evidence(dir, new Set(x.fronts?.filter((f) => f.state !== "open").map((f) => f.name)), new Set(x.fronts?.map((f) => f.name)));
  writeFileSync(`${prefix}.md`, buildPrompt(x, ev.fixes, ev.reviews));
  // A failed watchdog (e.g. a model catalog timeout) gets one retry with the next candidate, never the same agent.
  const excluded: string[] = [];
  let first: { rc: number; agent?: string } | undefined;
  const scratches: string[] = [];
  try {
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = orq("pick", "watchdog", "--level", "simple", "-w", ws, ...(implPick ? ["--impl-agent", implPick] : []), ...reviewers.flatMap((r) => ["--review-agent", r]), ...excluded.flatMap((e) => ["--exclude-agent", e]));
    if (p.status !== 0) {
      if (first) { console.error(m("the watchdog agent failed; no diagnosis written", "o agente watchdog falhou; diagnóstico não gravado")); return first.rc; }
      console.error(p.stderr.trim() || `orq pick watchdog: exit ${p.status}`); return p.status ?? 1;
    }
    const picked = p.stdout.trim().split(/\s+/), agent = /(?:^|\s)-a (\S+)/.exec(p.stdout)?.[1];
    // The agent runs in a scratch folder (everything it needs is in the prompt): it can't touch the issue files, even write sandboxed.
    const scratch = mkdtempSync(join(tmpdir(), "orq-watchdog-"));
    scratches.push(scratch);
    const run = `${prefix}-${attempt}`;
    {
      writeFileSync(`${run}.md`, readFileSync(`${prefix}.md`));
      const a = orq("agent", ...picked, "-r", "-t", `${id} watchdog`, "-d", scratch, "-g", "watchdog", "-o", run, "--", `${run}.md`);
      process.stderr.write(a.stderr); process.stdout.write(a.stdout);
      const rc = a.status !== 0 ? a.status ?? 1 : await finish(await wait(["--timeout", String(WATCHDOG_TIMEOUT), run]), run, out, agent, attempt === 1 || !agent);
      if (rc === 0 || rc === 124 || !agent) return rc;
      if (attempt === 0) console.error(m(`watchdog ${agent} failed; retrying with another agent`, `watchdog ${agent} falhou; tentando com outro agente`));
      first = { rc }; excluded.push(agent);
    }
  }
  return first?.rc ?? 1;
  // Removed only after every attempt, and best-effort: on Windows a just-finished agent can still hold its cwd (EPERM/EBUSY).
  } finally {
    for (const s of scratches) { try { rmSync(s, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp dir: the OS cleans it */ } }
  }
}

async function finish(rc: number, prefix: string, out: string, agent?: string, final = true): Promise<number> {
  if (rc === 124) { console.error(m(`diagnosis not written: the watchdog agent did not finish in ${WATCHDOG_TIMEOUT}s`, `diagnóstico não gravado: o agente watchdog não terminou em ${WATCHDOG_TIMEOUT}s`)); return 124; }
  if (rc !== 0 || !existsSync(`${prefix}.out.md`)) { if (final) console.error(m("the watchdog agent failed; no diagnosis written", "o agente watchdog falhou; diagnóstico não gravado")); return 1; }
  copyFileSync(`${prefix}.out.md`, out);
  console.log(m(`diagnosis saved to ${out}${agent ? ` (by ${agent})` : ""}`, `diagnóstico gravado em ${out}${agent ? ` (por ${agent})` : ""}`));
  console.log(recommendation(readFileSync(out, "utf8")) ?? m("(no RECOMMENDATION line in the answer)", "(sem linha RECOMMENDATION na resposta)"));
  return 0;
}
