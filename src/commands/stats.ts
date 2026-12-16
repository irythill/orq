// orq stats [-w <workspace>] [--days N] [--json] [--second-reviewer] [--underclass]   agent scoreboard from the .orquestra/ history (src/stats.ts)
import { statSync } from "node:fs";
import { join } from "node:path";
import { agentDisplayName } from "../agents.js";
import { getPath, loadConfig } from "../config.js";
import { m } from "../i18n.js";
import { expand, workspacesSeenInAgentState } from "../paths.js";
import { collectRuns, rows, secondReviewerStats, underclassStats } from "../stats.js";

export const USAGE = "orq stats [-w <workspace>] [--days N] [--json] [--second-reviewer] [--underclass]   scoreboard per agent and model; use -w for a workspace with .orquestra/ history";

const k = (n: number | null) => (n === null ? "-" : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const ORDER = ["impl", "fix", "review", "watchdog", "other"];

export function stats(argv: string[]): number {
  let ws: string | undefined, days = 30, json = false, onlySecond = false, onlyUnderclass = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-w") ws = expand(argv[++i]);
    else if (argv[i] === "--days") days = Number(argv[++i]);
    else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--second-reviewer") onlySecond = true;
    else if (argv[i] === "--underclass") onlyUnderclass = true;
    else { console.error(USAGE); return 2; }
  }
  // Default workspace: the config's (nearest .orq/ upwards), else the current folder.
  ws ??= (getPath(loadConfig().cfg, "_workspace") as string | null) ?? process.cwd();
  let hasHistory = false;
  try { hasHistory = statSync(join(ws, ".orquestra")).isDirectory(); } catch { /* no local run history */ }
  if (!hasHistory) {
    const seen = workspacesSeenInAgentState().slice(0, 5).map((x) => x.workspace);
    console.error(m(`orq stats: no .orquestra/ folder in ${ws}; workspaces with runs: ${seen.join(", ") || "none found"}`,
      `orq stats: não há pasta .orquestra/ em ${ws}; workspaces com execuções: ${seen.join(", ") || "nenhum encontrado"}`));
    return 1;
  }
  const cfg = loadConfig(ws).cfg;
  const runs = collectRuns(ws, days, Number(getPath(cfg, "policy.max_rounds") ?? 2)), rs = rows(runs, cfg);
  const second = secondReviewerStats(ws, runs);
  const underclassRounds = Number(getPath(cfg, "policy.underclass_rounds") ?? 2);
  const underclass = underclassStats(ws, days, underclassRounds);
  if (json) { console.log(JSON.stringify(onlySecond ? second : onlyUnderclass ? underclass : rs, null, 2)); return 0; }
  if (!onlySecond && !onlyUnderclass) {
    console.log(m(`Scoreboard for the last ${days} days in ${ws} (${runs.length} runs; medians per run)`,
      `Placar dos últimos ${days} dias em ${ws} (${runs.length} execuções; medianas por execução)`) + "\n");
    const hdr = `${m("role", "papel").padEnd(7)} ${m("agent", "agente").padEnd(24)} ${m("model", "modelo").padEnd(22)} ${"n".padStart(4)} `
      + `${"ok%".padStart(5)} ${m("approved%", "aprov%").padStart(12)} ${"min".padStart(6)} ${m("new tok", "tok novos").padStart(10)} `
      + `${m("total tok", "tok total").padStart(10)} ${"loop%".padStart(9)} ${"halluc%".padStart(9)}`;
    console.log(hdr + "\n" + "-".repeat(hdr.length));
    for (const x of [...rs].sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || b.n - a.n)) {
      const ap = x.approved !== null ? `${x.approved}% (${x.n_appr})` : "-";
      const rate = (v?: number | null, n?: number) => (v != null ? `${v}% (${n})` : "-");
      console.log(`${x.role.padEnd(7)} ${(x.display ?? x.agent).slice(0, 24).padEnd(24)} ${x.model.slice(0, 22).padEnd(22)} ${String(x.n).padStart(4)} `
        + `${String(x.ok).padStart(5)} ${ap.padStart(12)} ${String(x.min ?? "-").padStart(6)} ${k(x.new).padStart(10)} ${k(x.tot).padStart(10)} `
        + `${rate(x.loop, x.n_loop).padStart(9)} ${rate(x.halluc, x.n_halluc).padStart(9)}`);
    }
    const designRows = rs.filter((x) => x.role === "review" && x.design);
    if (designRows.length) {
      console.log(`\n${m("Design rubric", "Rubrica de design")}`);
      const dh = `${m("reviewer", "revisor").padEnd(14)} ${m("model", "modelo").padEnd(22)} ${m("reviews", "revisões").padStart(7)} `
        + `${m("per review", "por revisão").padStart(10)} ${m("per 100 lines", "por 100 linhas").padStart(14)} `
        + `${m("accepted", "aceitos").padStart(12)} ${m("invalid", "inválidos").padStart(12)} ${m("add/remove", "ad./rem.").padStart(10)} ${m("extra rounds", "rodadas extras").padStart(13)}`;
      console.log(dh + "\n" + "-".repeat(dh.length));
      for (const x of designRows) {
        const d = x.design!;
        const rate = (n: number, total: number, pct: number | null) => pct === null ? "-" : `${pct}% (${n}/${total})`;
        console.log(`${(x.display ?? x.agent).slice(0, 14).padEnd(14)} ${x.model.slice(0, 22).padEnd(22)} ${String(d.reviews).padStart(7)} `
          + `${d.perReview.toFixed(2).padStart(10)} ${(d.per100Lines === null ? "-" : d.per100Lines.toFixed(2)).padStart(14)} `
          + `${rate(d.accepted, d.accepted + d.ignored, d.acceptanceRate).padStart(12)} ${rate(d.invalid, d.findings, d.invalidRate).padStart(12)} `
          + `${`${d.add}/${d.remove}`.padStart(10)} ${String(d.extraRounds).padStart(13)}`);
      }
    }
  }
  if (onlySecond && !second.pairs) console.log(m("No paired reviews with both verdicts.", "Nenhum par de revisões com os dois vereditos."));
  if (second.pairs) {
    console.log(`${onlySecond ? "" : "\n"}${m("Second reviewer", "Segundo revisor")} (${second.pairs} ${m("paired verdicts", "pares com veredito")})`);
    const sh = `${m("level", "nível").padEnd(9)} ${m("diff lines", "linhas diff").padEnd(12)} ${m("pairs", "pares").padStart(5)} ${m("only-second catches", "achados só do segundo").padStart(22)} ${m("rate", "taxa").padStart(6)}`;
    console.log(sh + "\n" + "-".repeat(sh.length));
    for (const g of second.groups)
      console.log(`${g.level.padEnd(9)} ${g.bucket.padEnd(12)} ${String(g.pairs).padStart(5)} ${String(g.onlySecondCatches).padStart(22)} ${`${g.rate}%`.padStart(6)}`);
    console.log(`${m("total", "total").padEnd(9)} ${"".padEnd(12)} ${String(second.pairs).padStart(5)} ${String(second.onlySecondCatches).padStart(22)} ${`${second.rate}%`.padStart(6)}`);
  }
  if (onlyUnderclass && !underclass.byLevel.length) console.log(m("No implementation fronts to classify.", "Nenhuma frente de implementação para classificar."));
  if (underclass.byLevel.length) {
    const lead = onlySecond || onlyUnderclass ? "" : "\n";
    console.log(`${lead}${m(`Under-classification (≥${underclassRounds} rounds, or an escalated fix)`,
      `Subclassificação (≥${underclassRounds} rodadas, ou um fix escalado)`)}`);
    const gh = `${m("key", "chave").padEnd(28)} ${"n".padStart(4)} ${m("under", "sub").padStart(7)} ${m("rate", "taxa").padStart(6)}`;
    console.log(m("by level:", "por nível:") + "\n" + gh + "\n" + "-".repeat(gh.length));
    for (const g of underclass.byLevel)
      console.log(`${g.key.padEnd(28)} ${String(g.n).padStart(4)} ${String(g.under).padStart(7)} ${`${g.rate}%`.padStart(6)}`);
    console.log("\n" + m("by classifier:", "por classificador:") + "\n" + gh + "\n" + "-".repeat(gh.length));
    for (const g of underclass.byClassifier) {
      const classifier = /^([^/]+)\/(.+)$/.exec(g.key);
      const label = classifier ? `${agentDisplayName(cfg, classifier[1])}/${classifier[2]}` : g.key;
      console.log(`${label.slice(0, 28).padEnd(28)} ${String(g.n).padStart(4)} ${String(g.under).padStart(7)} ${`${g.rate}%`.padStart(6)}`);
    }
    const o = underclass.overrides;
    if (o.n) console.log("\n" + m(`Explicit --level overrode the classifier's suggestion in ${o.rate}% of ${o.n} suggestions (${o.overridden}).`,
      `--level explícito substituiu a sugestão do classificador em ${o.rate}% de ${o.n} sugestões (${o.overridden}).`));
  }
  return 0;
}
