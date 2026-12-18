#!/usr/bin/env node
// orq — one CLI for the orchestration. The old names (orq-config, orq-set, orq-lang, orq-block) call into this.
import { ConfigError, getPath, loadConfig } from "./config.js";
import { banner, infoLines, version } from "./banner.js";
import { detectLang, m, setLang } from "./i18n.js";
import { agent, USAGE as AGENT } from "./commands/agent.js";
import { USAGE as AGENT_SWITCH } from "./enabled.js";
import { board, USAGE as BOARD } from "./commands/board.js";
import { baseline, USAGE as BASELINE } from "./commands/baseline.js";
import { block, USAGE as BLOCK } from "./commands/block.js";
import { claim, USAGE as CLAIM } from "./commands/claim.js";
import { ci, USAGE as CI } from "./commands/ci.js";
import { completion, USAGE as COMPLETION } from "./commands/completion.js";
import { conductor, USAGE as CONDUCTOR } from "./commands/conductor.js";
import { up, USAGE as UP } from "./commands/up.js";
import { config, USAGE as CONFIG } from "./commands/config.js";
import { deps, USAGE as DEPS } from "./commands/deps.js";
import { dash, USAGE as DASH } from "./commands/dash.js";
import { feed, USAGE as FEED } from "./commands/feed.js";
import { gc, USAGE as GC } from "./commands/gc.js";
import { handoff, USAGE as HANDOFF } from "./commands/handoff.js";
import { instructions, USAGE as INSTRUCTIONS } from "./commands/instructions.js";
import { issue, USAGE as ISSUE } from "./commands/issue.js";
import { lang, USAGE as LANG } from "./commands/lang.js";
import { lock, USAGE as LOCK } from "./commands/lock.js";
import { noticeCmd, USAGE as NOTICE } from "./notice.js";
import { models, USAGE as MODELS } from "./commands/models.js";
import { pick, USAGE as PICK } from "./commands/pick.js";
import { quota, USAGE as QUOTA } from "./commands/quota.js";
import { rounds, USAGE as ROUNDS } from "./commands/rounds.js";
import { run, USAGE as RUN } from "./commands/run.js";
import { set, USAGE as SET } from "./commands/set.js";
import { setup, USAGE as SETUP } from "./commands/setup.js";
import { stats, USAGE as STATS } from "./commands/stats.js";
import { verify, USAGE as VERIFY } from "./commands/verify.js";
import { wait, USAGE as WAIT } from "./commands/wait.js";

const COMMANDS: Record<string, (argv: string[]) => number | Promise<number>> = { config, conductor, up, set, board, dash, lang, block, quota, pick, models, stats, rounds, setup, lock, claim, deps, gc, ci, handoff, run, agent, wait, instructions, issue, verify, baseline, notice: noticeCmd, feed,
  completion: (a) => completion(a, Object.keys(COMMANDS)) };

const usage = () => `orq <command> [args]

${SETUP}
${CONFIG}
${SET}
${LANG}
${QUOTA}
${PICK}
${MODELS}
${STATS}
${ROUNDS}
${BOARD}
${DASH}
${LOCK}
${RUN}
${AGENT}
${AGENT_SWITCH}
${WAIT}
${HANDOFF}
${VERIFY}
${BASELINE}
${INSTRUCTIONS}
${NOTICE}
${FEED}
${CONDUCTOR}
${UP}
${CLAIM}
${ISSUE}
${DEPS}
${GC}
${CI}
${COMPLETION}
${BLOCK.split("\n")[0]}
  (orq block --help ${m("for more", "para mais")})`;

async function main(argv: string[]): Promise<number> {
  try {
    setLang(detectLang(getPath(loadConfig().cfg, "ui.lang")));
  } catch { /* a broken config is reported by the command itself */ }
  const [cmd, ...rest] = argv;
  // The orc greets only a person at a terminal; scripts and conductors (no TTY) get the plain output.
  const hello = () => { try { process.stdout.write(banner(infoLines(loadConfig().cfg)) + (process.stdout.isTTY ? "\n" : "")); } catch { /* broken config: skip */ } };
  if (cmd === "-v" || cmd === "--version") { if (process.stdout.isTTY) hello(); else console.log(version()); return 0; }
  if (!cmd && process.stdout.isTTY) { hello(); console.log(usage()); return 0; }
  if (!cmd || cmd === "-h" || cmd === "--help") { console.log(usage()); return cmd ? 0 : 2; }
  const run = COMMANDS[cmd];
  if (!run) { console.error(`${m("unknown command", "comando desconhecido")}: ${cmd}\n\n${usage()}`); return 2; }
  try {
    return await run(rest);
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : `orq ${cmd}: ${(e as Error).message}`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
