// orq feed — what the agents told the conductor, in plain words, from <state>/notices.jsonl (src/notice.ts).
import { type Ev, logFile, readLog } from "../notice.js";

export const USAGE = "orq feed [-n N] [-f]            the agents' messages to the conductor in plain words (-f: follow live)";

/** A protocol line ([ORQ AGENT DONE] <title> status=… answer: …) as a sentence. */
export function sayLine(line: string): string {
  const done = /^\[(?:ORQ AGENT DONE|HERDR-AGENT DONE)\] (.*?)(?: status=(\S+)(.*?))?(?: answer: (\S+))?$/.exec(line);
  if (done) {
    const [, title, st, rest = "", answer] = done;
    const rc = /\brc=(\d+)/.exec(rest)?.[1];
    const head = st === undefined || st === "ok" ? `✓ ${title} finished`
      : st === "unconfirmed" ? `? ${title} ended, result not confirmed yet`
      : `✗ ${title} ${st === "died" ? "died" : st === "killed" ? "was stopped" : "failed"}${rc && rc !== "0" ? ` (exit ${rc})` : ""}`;
    return answer ? `${head} — ${"answer"}: ${answer}` : head;
  }
  const ci = /^\[ORQ CI\] (.*?) failed(?: \((\w+)\))?$/.exec(line);
  if (ci) return `✗ CI failed on ${ci[1]}` + (ci[2] ? ` (${ci[2].slice(0, 7)})` : "");
  const review = /^\[ORQ CI\] (.*?) review by (\S+)/.exec(line);
  if (review) return `• ${review[2]} reviewed ${review[1]}`;
  const retry = /^\[HERDR-AGENT RETRY\] (.*?) status=\S+.*? → \S+ \S+ -a (\S+)/.exec(line);
  if (retry) {
    const who = retry[1].replace(/ \S+$/, ""), from = /\S+$/.exec(retry[1])?.[0];
    return `↻ ${who}: ${from} failed, retrying with ${retry[2]}`;
  }
  const warn = /^\[ORQ AGENT WARN\] (.*)$/.exec(line);
  if (warn) return `! ${warn[1]}`;
  return line;
}

/** One log event as a sentence; undefined for the ones not worth a line (a plain successful try). */
export function sayEvent(e: Ev): string | undefined {
  const d = e.detail ?? "";
  switch (e.ev) {
    case "notice": return sayLine(e.line ?? "");
    case "try":
      if (d.startsWith("sent")) return undefined;
      if (d.startsWith("typing")) return "  … held: someone was typing in the conductor, trying again soon";
      if (d.startsWith("blocked")) return "  … the conductor had a dialog open, trying again";
      if (d.startsWith("no-agent")) return "  … no agent in the conductor's pane, trying again";
      return `  … attempt ${e.n ?? "?"} failed: ${d}`;
    case "delivered": return "  → delivered to the conductor";
    case "failed": return `  ✗ NOT delivered to the conductor${d ? `: ${d}` : ""}`;
    case "ack": return `• the conductor took up ${e.issue}`;
    case "redirect": return `• conductor moved: ${d}`;
  }
}

const clock = (at: number) => new Date(at).toTimeString().slice(0, 8);
const key = (e: Ev) => `${e.at}|${e.id}|${e.ev}|${e.n ?? ""}`;

export async function feed(argv: string[]): Promise<number> {
  let n = 30, follow = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-n") n = Number(argv[++i]);
    else if (argv[i] === "-f" || argv[i] === "--follow") follow = true;
    else { console.error(USAGE); return 2; }
  }
  const seen = new Set<string>();
  const show = (evs: Ev[]) => {
    for (const e of evs) {
      if (seen.has(key(e))) continue;
      seen.add(key(e));
      const s = sayEvent(e);
      if (s) console.log(`${clock(e.at)} ${s}`);
    }
  };
  const all = readLog();
  if (!all.length && !follow) { console.log(`nothing yet (${logFile()})`); return 0; }
  all.slice(0, -Math.max(1, n || 30)).forEach((e) => seen.add(key(e)));
  show(all);
  if (!follow) return 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    show(readLog());
  }
}
