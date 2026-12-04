// Quota per agent/account, from the sources in the [quota] config section:
//   "builtin"            claude: the account's usage (Anthropic OAuth usage endpoint, same login Claude Code uses)
//                        codex:  the rate_limits Codex writes into its latest session file
//                        antigravity: quota per model group from `agy -p /quota` (the keyring login agy keeps only
//                                 identifies the account: src/keyring.ts, Secret Service, Keychain, Credential Manager)
//                        opencode: the MiniMax Token Plan (/v1/token_plan/remains) with $MINIMAX_API_KEY or the key
//                                 OpenCode keeps in its auth.json; $MINIMAX_API_HOST for the China region
//                        copilot: premium requests left this month (`gh api /copilot_internal/user`; a monthly
//                                 allowance, shown in the week slot)
//   false                left out of the list entirely
//   "none"               no collector: never skipped for quota; use `orq block` when it runs out
//   { command = "..." }  any command printing lines "<name> 5h=NN% week=NN% [note]"
// Output line (read by orq-pick and the board): "<name> 5h=NN% week=NN% [reset5h=epoch] [resetweek=epoch] [asof=epoch] [note]".
//   -  = the plan has no such window (not limiting);  ? = no data (expired login, collector failed).
//   reset5h/resetweek (epoch seconds, optional) sit between the windows and the note: whichever window's reset time
//   the collector could read, when it's known. asof (epoch seconds): when the figures were read, on a line that is not
//   a fresh reading (Codex's last session, a cached reading); orq pick weighs an old one less.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { claudeAccounts } from "./accounts.js";
import { loadConfig, type Obj } from "./config.js";
import { writeAtomic } from "./fsutil.js";
import { readSecret } from "./keyring.js";
import { stateDir } from "./paths.js";
import { m } from "./i18n.js";
import { modelKey } from "./pick.js";

export type Pct = number | "-" | "?";
/** span5h/spanWeek: the window's length in minutes when it is not the usual 5 h / 7 days (Codex free's 30 days, Copilot's month). */
export interface QuotaLine { name: string; five: Pct; week: Pct; reset5h?: number; resetWeek?: number; span5h?: number; spanWeek?: number; asOf?: number; note?: string }
export type Source = "builtin" | "none" | false | { command: string };

const show = (p: Pct) => (typeof p === "number" ? `${Math.floor(p)}%` : p);
// reset5h/resetweek (epoch seconds) sit between the windows and the note: parseQuota/parseWindows only look at the
// first three words, so old cached lines (no reset fields) and lines with them both parse the same way.
export const format = (q: QuotaLine) => `${q.name} 5h=${show(q.five)} week=${show(q.week)}`
  + (q.reset5h !== undefined ? ` reset5h=${q.reset5h}` : "") + (q.resetWeek !== undefined ? ` resetweek=${q.resetWeek}` : "")
  + (q.span5h !== undefined ? ` span5h=${q.span5h}` : "") + (q.spanWeek !== undefined ? ` spanweek=${q.spanWeek}` : "")
  + (q.asOf !== undefined ? ` asof=${q.asOf}` : "") + (q.note ? ` [${q.note}]` : "");
const noData = (name: string, note: string): QuotaLine => ({ name, five: "?", week: "?", note });

const WD: [string, string][] = [["Sun", "dom"], ["Mon", "seg"], ["Tue", "ter"], ["Wed", "qua"], ["Thu", "qui"], ["Fri", "sex"], ["Sat", "sáb"]];
/** A reset epoch (seconds) as "14:30" when it falls today, else weekday + time. */
export function humanReset(epochSec: number, now = Date.now()): string {
  const d = new Date(epochSec * 1000), n = new Date(now);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === n.toDateString()) return hhmm;
  const [en, pt] = WD[d.getDay()];
  return `${m(en, pt)} ${hhmm}`;
}

// --- last good reading per account ----------------------------------------------------------------------------------
// The usage endpoint rate-limits (HTTP 429) — often exactly when an account is busy or exhausted. Then the last good
// reading beats "?": orq-pick must keep seeing an account at 100 %. Each window's figure holds until that window
// resets (then it is 0 %); a window without a reset time is kept for up to 5 h.
interface Cached { pct: Pct; resetsAt?: string }
const KEEP_MS = 5 * 3600_000;
const cacheFile = (name: string) => join(stateDir(), "quota", `${name}.json`);

const resetOf = (w: Cached): number | undefined => {
  const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  return Number.isNaN(t) ? undefined : Math.floor(t / 1000);
};

// `acct` identifies the login behind a reading (antigravity: one login per machine, swapped by the user): a cache
// written under another login must never stand in for this one.
function remember(name: string, five: Cached, week: Cached, acct?: string, extra?: Record<string, unknown>): QuotaLine {
  try { writeAtomic(cacheFile(name), JSON.stringify({ five, week, at: Date.now(), ...(acct ? { acct } : {}), ...extra })); } catch { /* best effort */ }
  const r5 = resetOf(five), rw = resetOf(week);
  return { name, five: five.pct, week: week.pct, ...(r5 !== undefined ? { reset5h: r5 } : {}), ...(rw !== undefined ? { resetWeek: rw } : {}) };
}

/** The cached reading (its age in the note), window by window; nothing usable → the "no data" line. */
export function fromCache(name: string, why: string, now = Date.now(), acct?: string): QuotaLine {
  try {
    const c = JSON.parse(readFileSync(cacheFile(name), "utf8")) as { five: Cached; week: Cached; at: number; acct?: string };
    if (acct !== undefined && c.acct !== acct) return noData(name, why); // another login's reading
    const still = (w: Cached): Pct | undefined => {
      if (w.resetsAt) { const t = Date.parse(w.resetsAt); if (!Number.isNaN(t)) return t > now ? w.pct : 0; }
      return now - c.at < KEEP_MS ? w.pct : undefined;
    };
    const five = still(c.five), week = still(c.week);
    if (five !== undefined && week !== undefined) {
      const min = Math.round((now - c.at) / 60_000);
      const r5 = resetOf(c.five), rw = resetOf(c.week);
      return { name, five, week, ...(r5 !== undefined && r5 * 1000 > now ? { reset5h: r5 } : {}),
        ...(rw !== undefined && rw * 1000 > now ? { resetWeek: rw } : {}), asOf: Math.floor(c.at / 1000),
        note: `${why}; ` + m(`last reading, ${min} min ago`, `última leitura, há ${min} min`) };
    }
  } catch { /* no cache */ }
  return noData(name, why);
}

// --- claude ---------------------------------------------------------------------------------------------------------
interface OAuth { accessToken?: string; expiresAt?: number }

function claudeToken(dir: string): OAuth | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8")).claudeAiOauth;
  } catch { /* not in a file: macOS keeps it in the Keychain */ }
  if (process.platform !== "darwin") return undefined;
  try { return JSON.parse(readSecret("Claude Code-credentials", userInfo().username) ?? "").claudeAiOauth; } catch { return undefined; }
}

export async function claudeQuota(name: string, dir: string): Promise<QuotaLine> {
  const t = claudeToken(dir);
  if (!t?.accessToken) return noData(name, m("not logged in", "sem login"));
  // Never refresh the token here (that would rotate Claude Code's login): an expired one just means "open claude".
  if (t.expiresAt && t.expiresAt < Date.now())
    return noData(name, m("login expired: open claude once", "login expirado: abra o claude uma vez"));
  try {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${t.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 401) return noData(name, m("login expired: open claude once", "login expirado: abra o claude uma vez"));
    if (!r.ok) return fromCache(name, `HTTP ${r.status}`);
    type W = { utilization?: number; resets_at?: string } | null | undefined;
    const j = await r.json() as Record<string, W>;
    const win = (w: W): Cached => ({ pct: typeof w?.utilization === "number" ? w.utilization : "-",
      ...(typeof w?.resets_at === "string" ? { resetsAt: w.resets_at } : {}) });
    return remember(name, win(j.five_hour), win(j.seven_day));
  } catch (e) {
    return fromCache(name, m("collector failed", "coletor falhou") + `: ${(e as Error).message}`);
  }
}

// --- codex ----------------------------------------------------------------------------------------------------------
function latestCodexSession(): string | undefined {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  let best: { f: string; t: number } | undefined;
  const walk = (d: string, depth: number) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        const t = statSync(p).mtimeMs;
        if (!best || t > best.t) best = { f: p, t };
      }
    }
  };
  walk(root, 0);
  return best?.f;
}

interface Window { used_percent?: number; window_minutes?: number; resets_at?: number }

/** The last rate_limits in a Codex session (.jsonl): a window up to 6 h = 5h; the longest one over that (10080 = week,
 *  43200 on the free plan = 30 days) fills the week slot, with `span` (minutes) when it isn't a week; reset → 0. */
export function codexFromSession(text: string, nowSec: number):
  { five: Pct; week: Pct; span?: number; span5?: number; reset5h?: number; resetWeek?: number } | undefined {
  let last: { primary?: Window; secondary?: Window } | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes('"rate_limits"')) continue;
    try {
      const find = (o: unknown): void => {
        if (o && typeof o === "object") {
          const r = (o as Record<string, unknown>).rate_limits;
          if (r && typeof r === "object") last = r as typeof last;
          Object.values(o).forEach(find);
        }
      };
      find(JSON.parse(line));
    } catch { /* partial line */ }
  }
  if (!last) return undefined;
  const ws = [last.primary, last.secondary].filter((w): w is Window => !!w);
  const pct = (w?: Window): Pct => !w ? "-" : (w.resets_at ?? 0) < nowSec ? 0 : Math.floor(w.used_percent ?? 0);
  const reset = (w?: Window): number | undefined => w?.resets_at !== undefined && w.resets_at >= nowSec ? w.resets_at : undefined;
  const short = ws.find((x) => (x.window_minutes ?? 0) <= 360);
  const long = ws.filter((x) => (x.window_minutes ?? 0) > 360).sort((a, b) => b.window_minutes! - a.window_minutes!)[0];
  const span = long && long.window_minutes !== 10080 ? long.window_minutes : undefined;
  const r5 = reset(short), rw = reset(long);
  const span5 = short && short.window_minutes && short.window_minutes !== 300 ? short.window_minutes : undefined;
  return { five: pct(short), week: pct(long), ...(span ? { span } : {}), ...(span5 ? { span5 } : {}), ...(r5 !== undefined ? { reset5h: r5 } : {}),
    ...(rw !== undefined ? { resetWeek: rw } : {}) };
}

export function codexQuota(): QuotaLine {
  const f = latestCodexSession();
  if (!f) return noData("codex", m("no Codex session yet", "nenhuma sessão do Codex ainda"));
  const q = codexFromSession(readFileSync(f, "utf8"), Date.now() / 1000);
  if (!q) return noData("codex", m("no limit data", "sem dados de limite"));
  const at = statSync(f).mtimeMs, age = Math.round((Date.now() - at) / 60_000);
  const { span, span5, ...pcts } = q;
  const d = span && Math.round(span / 1440);
  return { name: "codex", ...pcts, ...(span5 ? { span5h: span5 } : {}), ...(span ? { spanWeek: span } : {}), asOf: Math.floor(at / 1000), note: (d ? m(`${d}-day window in the week slot; `, `janela de ${d} dias no lugar da semana; `) : "")
    + m(`from the last session, ${age} min ago`, `da última sessão, há ${age} min`) };
}

// --- antigravity ----------------------------------------------------------------------------------------------------
// Antigravity meters quota per model group (Gemini; Claude and GPT), each with a 5-hour and a weekly window. Only agy's
// own `/quota` sees every group (a direct Cloud Code call with the same login leaves the Gemini group out, and the old
// per-model `fetchAvailableModels` figures stay at 0% used), so the collector runs `agy -p /quota` and reads its JSON.
/** A learned bucket for one model: % used, when it resets, and whether that is the weekly window (reset more than 6 h away). */
export interface ModelBucket { used: number; resetsAt: string; week: boolean; learned?: boolean }
/** One model group's pair of windows. */
export interface GroupQuota { five: Cached; week: Cached }
interface AgyBucket { id?: string; window?: string; remaining_fraction?: number; reset_time?: string }
interface AgyGroup { name?: string; description?: string; buckets?: AgyBucket[] }

/** A group's line key: the model families it lists ("Models within this group: Claude Opus 5.5, GPT-OSS 120B" ->
 *  "claude+gpt"), so `modelKey` maps a model id to it by its first word; else the bucket id's prefix. */
export function groupKey(g: AgyGroup): string {
  const list = /:\s*(.+)$/.exec(g.description ?? "")?.[1];
  const fams = [...new Set((list ?? "").split(",").map((x) => x.trim().split(/[\s-]/)[0].toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean))];
  if (fams.length) return fams.join("+");
  const id = g.buckets?.find((b) => b.id)?.id;
  return id ? id.replace(/-(weekly|5h)$/, "") : (g.name ?? "group").toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

/** The groups of agy's `/quota` JSON (`command.data.groups`), and the agent's own pair: of the groups its configured
 *  `models` fall in (all groups when none map), the one with the most room left (the agent still has quota while any
 *  of them does; `orq pick` checks a model against its own group). An exhausted bucket may omit remaining_fraction
 *  (proto default 0 is not serialized), so a reset time with no fraction is 0 left. */
export function antigravityFromGroups(groups: AgyGroup[], models: string[] = []):
    { five: Cached; week: Cached; groups: Record<string, GroupQuota> } {
  const out: Record<string, GroupQuota> = {};
  for (const g of groups ?? []) {
    const q: GroupQuota = { five: { pct: "-" }, week: { pct: "-" } };
    for (const b of g.buckets ?? []) {
      const slot = b.window === "5h" ? "five" : b.window === "weekly" ? "week" : undefined;
      if (!slot) continue;
      const left = typeof b.remaining_fraction === "number" ? b.remaining_fraction : b.reset_time ? 0 : 1;
      q[slot] = { pct: Math.min(100, Math.max(0, Math.round((1 - left) * 100))), ...(b.reset_time ? { resetsAt: b.reset_time } : {}) };
    }
    out[groupKey(g)] = q;
  }
  const worst = (q: GroupQuota) => Math.max(...[q.five.pct, q.week.pct].map((p) => (typeof p === "number" ? p : 0)));
  const keys = Object.keys(out);
  const used = new Set(models.map((x) => modelKey(x, keys)).filter((k): k is string => !!k));
  const best = (used.size ? [...used] : keys).map((k) => out[k]).sort((x, y) => worst(x) - worst(y))[0];
  return { five: best?.five ?? { pct: "-" }, week: best?.week ?? { pct: "-" }, groups: out };
}

/** One quota line per group, named "<agent>/<group>"; a window whose reset has passed since the reading reads 0%. */
export function groupLines(name: string, groups: Record<string, GroupQuota>, now = Date.now(), note?: string): QuotaLine[] {
  const win = (w: Cached): [Pct, number | undefined] => {
    const at = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (Number.isNaN(at)) return [w.pct, undefined];
    return at > now ? [w.pct, Math.floor(at / 1000)] : [0, undefined];
  };
  return Object.entries(groups).map(([key, q]) => {
    const [five, r5] = win(q.five), [week, rw] = win(q.week);
    return { name: `${name}/${key}`, five, week, ...(r5 !== undefined ? { reset5h: r5 } : {}),
      ...(rw !== undefined ? { resetWeek: rw } : {}), ...(note ? { note } : {}) };
  });
}

/** One quota line per learned model bucket, named "<agent>/<model>", in the 5h or the week slot and "-" in the other. */
export function modelLines(name: string, buckets: Record<string, ModelBucket>, now = Date.now(), note?: string): QuotaLine[] {
  const out: QuotaLine[] = [];
  for (const [id, b] of Object.entries(buckets)) {
    const at = Date.parse(b.resetsAt);
    if (Number.isNaN(at) || at <= now) continue; // reset since the reading: no figure to stand on
    const reset = Math.floor(at / 1000);
    out.push({ name: `${name}/${id}`, five: b.week ? "-" : b.used, week: b.week ? b.used : "-",
      ...(b.week ? { resetWeek: reset } : { reset5h: reset }), ...(note ? { note } : {}) });
  }
  return out;
}

/** Learned exhausted buckets (from a run that hit the limit) that still stand: until their reset, unless the model's
 *  group now has room left in that window. */
export function mergeLearned(groups: Record<string, GroupQuota>, learned: Record<string, ModelBucket>, now = Date.now()): Record<string, ModelBucket> {
  const out: Record<string, ModelBucket> = {};
  for (const [id, b] of Object.entries(learned)) {
    if (!b.learned || Date.parse(b.resetsAt) <= now) continue;
    const key = modelKey(id, Object.keys(groups));
    const pct = key ? groups[key][b.week ? "week" : "five"].pct : undefined;
    if (typeof pct === "number" && pct < 100) continue; // the group has quota again
    out[id] = b;
  }
  return out;
}

/** Record that a run found `model` out of quota for `secs` more seconds (best effort; keeps the cached reading). */
export function learnExhausted(name: string, model: string, secs: number, acct?: string, now = Date.now()): ModelBucket {
  const at = now + secs * 1000;
  const b: ModelBucket = { used: 100, resetsAt: new Date(at).toISOString(), week: at - now > 6 * 3600_000, learned: true };
  try {
    let c: { five: Cached; week: Cached; at: number; acct?: string; buckets?: Record<string, ModelBucket> } = { five: { pct: "-" }, week: { pct: "-" }, at: now };
    try { c = JSON.parse(readFileSync(cacheFile(name), "utf8")); } catch { /* none yet */ }
    if (acct !== undefined && c.acct !== undefined && c.acct !== acct) c = { five: { pct: "-" }, week: { pct: "-" }, at: now };
    const buckets = { ...(c.buckets ?? {}), [model]: b };
    writeAtomic(cacheFile(name), JSON.stringify({ ...c, ...(acct ? { acct } : {}), buckets }));
  } catch { /* best effort */ }
  return b;
}

/** The groups and learned model buckets of the last good reading, when it was this login's. */
function cachedAgy(name: string, acct?: string): { groups: Record<string, GroupQuota>; buckets: Record<string, ModelBucket> } {
  try {
    const c = JSON.parse(readFileSync(cacheFile(name), "utf8")) as { groups?: Record<string, GroupQuota>; buckets?: Record<string, ModelBucket>; acct?: string };
    return acct !== undefined && c.acct !== acct ? { groups: {}, buckets: {} } : { groups: c.groups ?? {}, buckets: c.buckets ?? {} };
  } catch { return { groups: {}, buckets: {} }; }
}

export function agyToken(): { access?: string; expiry?: string; refresh: boolean; acct?: string } | undefined {
  // agy (go-keyring) keeps {"token": {access_token, expiry, ...}} under service "gemini", user "antigravity"
  // (on Windows go-keyring names the credential "gemini:antigravity").
  const raw = readSecret("gemini", "antigravity", "gemini:antigravity");
  if (!raw) return undefined;
  try {
    const t = JSON.parse(raw).token;
    // The refresh token is stable for a login and differs between accounts (the access token rotates hourly).
    const id = t?.refresh_token ?? t?.id_token;
    return { access: t?.access_token, expiry: t?.expiry, refresh: !!t?.refresh_token,
      ...(id ? { acct: createHash("sha256").update(String(id)).digest("hex").slice(0, 16) } : {}) };
  } catch { return undefined; }
}

/** Why the stored agy token can't be used as is: idle (expired, agy renews it on its next run) or login expired (no refresh token). */
export function agyNote(t: { expiry?: string; refresh: boolean }, now = Date.now()): string | undefined {
  const at = t.expiry ? Date.parse(t.expiry) : NaN;
  if (Number.isNaN(at) || at >= now) return undefined;
  return t.refresh ? m("token idle (agy refreshes on next run)", "token ocioso (o agy renova no próximo uso)")
    : m("login expired: run `agy models`", "login expirado: rode `agy models`");
}

/** The model ids configured for the agents that draw on quota `name` (its `quota` list, or the agent's own name). */
export function configuredModels(cfg: Obj, name: string): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") { const id = v.split("@")[0].trim(); if (id) out.add(id); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const [agent, a] of Object.entries((cfg.agents ?? {}) as Record<string, Obj>)) {
    const draws = Array.isArray(a?.quota) ? a.quota.map(String).includes(name) : agent === name;
    if (draws) walk(a?.models);
  }
  return [...out];
}

/** agy's `/quota` in print mode, as JSON; rejects with agy's own message when it can't answer (no login, no agy). */
function agyQuotaJson(): Promise<{ status?: string; response?: string; command?: { data?: { groups?: AgyGroup[] } } }> {
  return new Promise((res, rej) => execFile("agy", ["-p", "/quota", "--output-format", "json"],
    { encoding: "utf8", timeout: 30_000, cwd: tmpdir(), windowsHide: true }, (err, out) => {
      try { return res(JSON.parse(out)); } catch { /* not JSON: fall through to the error */ }
      rej(new Error((err?.message ?? out).trim().split("\n")[0] || "no output"));
    }));
}

export async function antigravityQuota(): Promise<QuotaLine[]> {
  const name = "antigravity";
  // The keyring login only identifies the account (agy swaps logins per machine); agy reads and renews it itself.
  const acct = agyToken()?.acct;
  const cached = cachedAgy(name, acct);
  const stale = (why: string): QuotaLine[] => {
    const line = fromCache(name, why, undefined, acct);
    return [line, ...groupLines(name, cached.groups, Date.now(), line.note),
      ...modelLines(name, mergeLearned(cached.groups, cached.buckets), Date.now(), line.note)];
  };
  try {
    const j = await agyQuotaJson();
    const raw = j.command?.data?.groups;
    if (j.status !== "SUCCESS" || !raw?.length) return stale((j.response ?? "").trim().split("\n")[0] || m("no quota groups", "sem grupos de cota"));
    let models: string[] = [];
    try { models = configuredModels(loadConfig().cfg, name); } catch { /* no config: every group counts */ }
    const { five, week, groups } = antigravityFromGroups(raw, models);
    const buckets = mergeLearned(groups, cached.buckets);
    return [remember(name, five, week, acct, { groups, buckets }), ...groupLines(name, groups), ...modelLines(name, buckets)];
  } catch (e) {
    return stale(m("collector failed", "coletor falhou") + `: ${(e as Error).message}`);
  }
}

// --- copilot --------------------------------------------------------------------------------------------------------
/** The same moment one calendar month earlier; a day the month lacks (31 Mar → Feb) clamps to its last day. */
export function monthBefore(d: Date): Date {
  const out = new Date(d);
  out.setDate(1);
  out.setMonth(out.getMonth() - 1);
  out.setDate(Math.min(d.getDate(), new Date(out.getFullYear(), out.getMonth() + 1, 0).getDate()));
  return out;
}

/** Premium requests used this month, from the snapshot `gh api /copilot_internal/user` returns. No 5h window. */
export function copilotFromUser(j: unknown): QuotaLine {
  const u = j as { quota_snapshots?: { premium_interactions?: { percent_remaining?: number; unlimited?: boolean } };
    quota_reset_date?: string };
  const p = u?.quota_snapshots?.premium_interactions;
  if (!p) return noData("copilot", m("no premium request data", "sem dados de requisições premium"));
  // A bare date ("2026-11-01") would parse as UTC midnight: local midnight matches the date the note itself shows
  // (same fix as parseLocal in commands/block.ts).
  const at = u.quota_reset_date
    ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(u.quota_reset_date) ? `${u.quota_reset_date}T00:00` : u.quota_reset_date)
    : NaN;
  const prev = Number.isNaN(at) ? new Date(NaN) : monthBefore(new Date(at));
  const resetWeek = Number.isNaN(at) ? {} : { resetWeek: Math.floor(at / 1000), spanWeek: Math.round((at - prev.getTime()) / 60_000) };
  if (p.unlimited) return { name: "copilot", five: "-", week: "-", note: m("unlimited", "ilimitado") };
  if (typeof p.percent_remaining !== "number") return noData("copilot", m("no premium request data", "sem dados de requisições premium"));
  const reset = u.quota_reset_date ? m(`, resets ${u.quota_reset_date}`, `, renova em ${u.quota_reset_date}`) : "";
  return { name: "copilot", five: "-", week: Math.max(0, 100 - p.percent_remaining), ...resetWeek,
    note: m("monthly premium requests", "requisições premium do mês") + reset };
}

export function copilotQuota(): QuotaLine {
  const r = spawnSync("gh", ["api", "/copilot_internal/user"], { encoding: "utf8", timeout: 15_000 });
  if (r.error || r.status !== 0) return noData("copilot", m("gh api failed (gh auth login?)", "gh api falhou (gh auth login?)"));
  try { return copilotFromUser(JSON.parse(r.stdout)); }
  catch { return noData("copilot", m("collector failed", "coletor falhou")); }
}

// --- minimax (opencode) ---------------------------------------------------------------------------------------------
interface MiniMaxModel {
  end_time?: number; weekly_end_time?: number;
  current_interval_remaining_percent?: number; current_weekly_remaining_percent?: number;
}

/** Worst usage per window across the plan's models (remaining % → used %); resets from the windows' end times. */
export function minimaxFromRemains(j: { model_remains?: MiniMaxModel[] }): { five: Cached; week: Cached } | undefined {
  const ms = j?.model_remains ?? [];
  if (!ms.length) return undefined;
  const worst = (pct: keyof MiniMaxModel, end: keyof MiniMaxModel): Cached => {
    let w: Cached = { pct: "-" };
    for (const x of ms) {
      if (typeof x[pct] !== "number") continue;
      const used = 100 - x[pct]!;
      if (w.pct === "-" || used > (w.pct as number))
        w = { pct: used, ...(typeof x[end] === "number" ? { resetsAt: new Date(x[end]!).toISOString() } : {}) };
    }
    return w;
  };
  return { five: worst("current_interval_remaining_percent", "end_time"),
    week: worst("current_weekly_remaining_percent", "weekly_end_time") };
}

export function minimaxKey(): string | undefined {
  if (process.env.MINIMAX_API_KEY) return process.env.MINIMAX_API_KEY;
  const data = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  try { return JSON.parse(readFileSync(join(data, "opencode", "auth.json"), "utf8")).minimax?.key; } catch { return undefined; }
}

export async function minimaxQuota(name: string): Promise<QuotaLine> {
  const key = minimaxKey();
  // OpenCode may run another provider: without a MiniMax key there is nothing to limit.
  if (!key) return { name, five: "-", week: "-", note: m("no MiniMax key", "sem chave da MiniMax") };
  try {
    const host = process.env.MINIMAX_API_HOST ?? "api.minimax.io";
    const r = await fetch(`https://${host}/v1/token_plan/remains`, {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return fromCache(name, `HTTP ${r.status}`);
    const j = await r.json() as { model_remains?: MiniMaxModel[]; base_resp?: { status_code?: number; status_msg?: string } };
    if (j.base_resp?.status_code) return fromCache(name, `MiniMax ${j.base_resp.status_code}: ${j.base_resp.status_msg ?? ""}`.trim());
    const q = minimaxFromRemains(j);
    return q ? remember(name, q.five, q.week) : noData(name, m("no plan data", "sem dados do plano"));
  } catch (e) {
    return fromCache(name, m("collector failed", "coletor falhou") + `: ${(e as Error).message}`);
  }
}

// --- command ----------------------------------------------------------------------------------------------------------
function commandQuota(name: string, cmd: string): string[] {
  const r = spawnSync(cmd, { shell: true, encoding: "utf8", timeout: 30_000 });
  const lines = (r.stdout ?? "").split(/\r?\n/).filter((l) => /\S+ 5h=\S+ week=\S+/.test(l));
  return lines.length ? lines : [format(noData(name, m("collector failed", "coletor falhou")))];
}

// --- all --------------------------------------------------------------------------------------------------------------
/** One or more output lines per configured source, in config order. `want` filters by line name. */
export async function collect(sources: Record<string, Source>, want: string[] = []): Promise<string[]> {
  const wanted = (n: string) => !want.length || want.includes(n);
  const jobs: Promise<string[]>[] = Object.entries(sources).map(async ([name, src]) => {
    if (src === false) return [];
    if (src === "none")
      return wanted(name) ? [format({ name, five: "-", week: "-", note: m("no quota collector", "sem coletor de cota") })] : [];
    if (typeof src === "object" && src && "command" in src)
      return commandQuota(name, src.command).filter((l) => wanted(l.split(" ")[0]));
    if (name === "claude") {
      const accs = claudeAccounts().filter((a) => wanted(a.name) || (want.includes("claude")));
      return (await Promise.all(accs.map((a) => claudeQuota(a.name, a.dir)))).map(format);
    }
    if (name === "codex") return wanted(name) ? [format(codexQuota())] : [];
    if (name === "antigravity") return wanted(name) ? (await antigravityQuota()).map(format) : [];
    if (name === "copilot") return wanted(name) ? [format(copilotQuota())] : [];
    if (name === "opencode" || name === "minimax") return wanted(name) ? [format(await minimaxQuota(name))] : [];
    return wanted(name) ? [format(noData(name, m("no builtin collector: use \"none\" or a command",
      "sem coletor embutido: use \"none\" ou um comando")))] : [];
  });
  return (await Promise.all(jobs)).flat();
}
