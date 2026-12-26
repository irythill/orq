// Where orq keeps its files, per OS. Linux/macOS keep the XDG paths the bash/Python scripts always used, so an
// existing ~/.config/orq and ~/.local/state/orq keep working; Windows uses %APPDATA% / %LOCALAPPDATA%.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";

const env = process.env;
const win = process.platform === "win32";

export function configDir(): string {
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "orq");
  if (win) return join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "orq");
  return join(homedir(), ".config", "orq");
}

export function stateDir(): string {
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "orq");
  if (win) return join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "orq", "state");
  return join(homedir(), ".local", "state", "orq");
}

/** The personal config file to write: $ORQ_CONFIG, else config.json if only that exists, else config.toml. */
export function userConfigFile(): string {
  if (env.ORQ_CONFIG) return env.ORQ_CONFIG;
  const toml = join(configDir(), "config.toml"), json = join(configDir(), "config.json");
  return existsSync(json) && !existsSync(toml) ? json : toml;
}

/** Expand a leading ~ and $VAR / ${VAR} (unknown variables are left as they are, like Python's expandvars). */
export function expand(s: string): string {
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = homedir() + s.slice(1);
  return s.replace(/\$(\w+)|\$\{(\w+)\}/g, (all, a, b) => env[a ?? b] ?? all);
}

/** Return the workspace root encoded by an agent prefix, or undefined when it has no `.orquestra` segment. */
export function workspaceOfPrefix(prefix: string): string | undefined {
  const normalized = prefix.replace(/\\/g, "/");
  const marker = normalized.toLowerCase().indexOf("/.orquestra/");
  if (marker < 0) return undefined;
  const root = normalized.slice(0, marker);
  if (!root) return undefined;
  return /^[a-z]:\//i.test(root) || root.startsWith("//")
    ? win32.resolve(root.replace(/\//g, "\\"))
    : resolve(root);
}

/** The issue a prefix or notice line is about: from an `.orquestra/<ID>/...` segment, else the first ID-looking word. */
export function issueOf(text: string): string | undefined {
  return /\.orquestra[\\/]([^\\/\s]+)[\\/]/.exec(text)?.[1] ?? /\b([A-Z][A-Z0-9]*-\d+)\b/.exec(text)?.[1];
}

/** Where `orq handoff` records the pane that replaced a conductor's. */
export const handoffFile = (pane: string): string => join(stateDir(), "handoff", pane.replace(/\W/g, "_"));

/** Read valid agent state records with their workspace and update time, newest first. */
export function agentStateWorkspaces(): { workspace: string; at: number; unit: string; pid: number; status?: string }[] {
  const dir = join(stateDir(), "agents");
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const records: { workspace: string; at: number; unit: string; pid: number; status?: string }[] = [];
  for (const file of files) {
    try {
      const state = JSON.parse(readFileSync(join(dir, file), "utf8")) as { prefix?: unknown; at?: unknown; end?: unknown; pid?: unknown; status?: unknown };
      if (typeof state.prefix !== "string") continue;
      const workspace = workspaceOfPrefix(state.prefix);
      if (!workspace) continue;
      const fileAt = statSync(join(dir, file)).mtimeMs;
      const at = Date.parse(String(state.end ?? state.at ?? "")) || fileAt;
      records.push({ workspace, at, unit: file.slice(0, -5), pid: Number(state.pid), status: typeof state.status === "string" ? state.status : undefined });
    } catch { /* ignore unreadable state files */ }
  }
  return records.sort((a, b) => b.at - a.at);
}

/** List distinct workspaces represented by agent state files, ordered by the most recent run in each workspace. */
export function workspacesSeenInAgentState(): { workspace: string; at: number }[] {
  const latest = new Map<string, number>();
  for (const { workspace, at } of agentStateWorkspaces()) latest.set(workspace, Math.max(latest.get(workspace) ?? 0, at));
  return [...latest].map(([workspace, at]) => ({ workspace, at })).sort((a, b) => b.at - a.at);
}
