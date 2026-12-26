/** Prints normalized live run progress, optionally following changes. */
import { resolve } from "node:path";
import { boardScope } from "./board.js";
import { expand } from "../paths.js";
import { collectProgress, type Progress } from "../progress.js";

export const USAGE = "orq progress [-w <workspace>]... [--issue <ID>] [--json] [--watch [--interval <s>]]   live run progress";
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const key = (p: Progress) => `${p.phase}|${p.state}|${p.status ?? ""}|${p.activity ?? ""}`;
const duration = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h${Math.floor(s % 3600 / 60)}m`; };
const line = (p: Progress, now: number) => `${p.phase} ${p.agent ?? "?"} ${p.issue ?? "?"} · ${duration(now - (p.startedAt ?? now))} · ${p.state}`
  + (p.activity ? ` · ${p.activity}` : "") + (p.state === "running" && now - (p.activityAt ?? p.startedAt ?? now) >= 300_000 ? ` · no activity ${duration(now - (p.activityAt ?? p.startedAt!))}` : "");

/** Parse and run `orq progress`. */
export async function progress(argv: string[]): Promise<number> {
  const workspaces: string[] = []; let issue: string | undefined, json = false, watch = false, interval = 5;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-w") workspaces.push(resolve(expand(argv[++i] ?? ".")));
    else if (a === "--issue") issue = argv[++i];
    else if (a === "--json") json = true;
    else if (a === "--watch") watch = true;
    else if (a === "--interval") interval = Math.max(1, Number(argv[++i]) || 5);
    else { console.error(USAGE); return 2; }
  }
  const implicit = workspaces.length === 0;
  if (implicit) workspaces.push(resolve(process.cwd()));
  const scope = boardScope(workspaces, implicit), seen = new Map<string, string>();
  const show = () => {
    const all = collectProgress(scope).filter((p) => p.state === "running" || p.state === "idle" || p.state === "blocked" || p.state === "queued")
      .filter((p) => !issue || p.issue?.toLowerCase() === issue.toLowerCase());
    if (!watch) {
      if (!all.length) { console.log("no live runs"); return; }
      if (json) console.log(JSON.stringify(all)); else all.forEach((p) => console.log(line(p, Date.now())));
      return;
    }
    for (const p of all) {
      const k = key(p); if (seen.get(p.unit) === k) continue;
      seen.set(p.unit, k);
      if (json) console.log(JSON.stringify(p)); else console.log(line(p, Date.now()));
    }
    for (const [unit] of seen) if (!all.some((p) => p.unit === unit)) {
      const ended = collectProgress(scope).find((p) => p.unit === unit);
      if (ended) { if (json) console.log(JSON.stringify(ended)); else console.log(line(ended, Date.now())); }
      seen.delete(unit);
    }
  };
  show();
  while (watch) { await pause(interval * 1000); show(); }
  return 0;
}
