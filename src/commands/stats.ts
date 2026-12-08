// orq stats [-w <workspace>] [--days N] [--json]   agent scoreboard from the .orquestra/ history (src/stats.ts)
import { statSync } from "node:fs";
import { join } from "node:path";
import { getPath, loadConfig } from "../config.js";
import { m } from "../i18n.js";
import { expand, workspacesSeenInAgentState } from "../paths.js";
import { collectRuns, rows, secondReviewerStats } from "../stats.js";

export const USAGE = "orq stats [-w <workspace>] [--days N] [--json] [--second-reviewer]   scoreboard per agent and model; use -w for a workspace with .orquestra/ history";

const k = (n: number | null) => (n === null ? "-" : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const ORDER = ["impl", "fix", "review", "watchdog", "other"];

export function stats(argv: string[]): number {
  let ws: string | undefined, days = 30, json = false, onlySecond = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-w") ws = expand(argv[++i]);
    else if (argv[i] === "--days") days = Number(argv[++i]);
    else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--second-reviewer") onlySecond = true;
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
  if (json) { console.log(JSON.stringify(onlySecond ? second : rs, null, 2)); return 0; }
  if (!onlySecond) {
    console.log(m(`Scoreboard for the last ${days} days in ${ws} (${runs.length} runs; medians per run)`,
      `Placar dos últimos ${days} dias em ${ws} (${runs.length} execuções; medianas por execução)`) + "\n");
    const hdr = `${m("role", "papel").padEnd(7)} ${m("agent", "agente").padEnd(12)} ${m("model", "modelo").padEnd(22)} ${"n".padStart(4)} `
      + `${"ok%".padStart(5)} ${m("approved%", "aprov%").padStart(12)} ${"min".padStart(6)} ${m("new tok", "tok novos").padStart(10)} `
      + `${m("total tok", "tok total").padStart(10)} ${"loop%".padStart(9)} ${"halluc%".padStart(9)}`;
    console.log(hdr + "\n" + "-".repeat(hdr.length));
    for (const x of [...rs].sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || b.n - a.n)) {
      const ap = x.approved !== null ? `${x.approved}% (${x.n_appr})` : "-";
      const rate = (v?: number | null, n?: number) => (v != null ? `${v}% (${n})` : "-");
      console.log(`${x.role.padEnd(7)} ${x.agent.padEnd(12)} ${x.model.slice(0, 22).padEnd(22)} ${String(x.n).padStart(4)} `
        + `${String(x.ok).padStart(5)} ${ap.padStart(12)} ${String(x.min ?? "-").padStart(6)} ${k(x.new).padStart(10)} ${k(x.tot).padStart(10)} `
        + `${rate(x.loop, x.n_loop).padStart(9)} ${rate(x.halluc, x.n_halluc).padStart(9)}`);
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
  return 0;
}
