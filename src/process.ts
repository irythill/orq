/**
 * ProcessHost — run a command under a memory cap, on any OS. Mode "kernel" uses `systemd-run --user
 * --scope -p MemoryMax=` on Linux with a systemd user session (the kernel kills just that command);
 * "watchdog" (macOS, Windows, Linux without systemd) samples the command's process tree periodically
 * and kills the whole tree above the cap; "off" applies no cap. "auto" = kernel when available, else
 * watchdog.
 */
import { lstatSync } from "node:fs";
import { getPriority, setPriority } from "node:os";
import { extname, resolve as resolvePath } from "node:path";
import { type ChildProcess, execFile, spawn, spawnSync, type StdioOptions } from "./spawn.js";

/** `env` with `PWD` (whatever its spelling: `Pwd`, `pwd`...) set to `folder`, resolved: OpenCode and other tools
 *  trust `PWD` over the process's real working directory, so a stale one inherited from the caller's shell would
 *  make a command look like it ran somewhere else (GH-420). On win32, env vars are case-insensitive, so every key
 *  spelled `PWD` is dropped first, leaving exactly one; elsewhere only `PWD` itself is touched (`Pwd` is a
 *  different variable there). Never mutates `env`. */
export function pwdEnv(env: NodeJS.ProcessEnv, folder: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out = { ...env };
  if (platform === "win32") for (const k of Object.keys(out)) if (k.toLowerCase() === "pwd") delete out[k];
  else delete out.PWD;
  out.PWD = resolvePath(folder);
  return out;
}

export type MemMode = "auto" | "kernel" | "watchdog" | "off";

/** Scheduling priority for agents (machine.agent_priority). CPUWeight/IOWeight only bite when the
 *  machine is busy, so an idle box runs at full speed; nice is inherited by the agent's children
 *  (tsc, npm, bun), where the CPU actually goes. */
export type Priority = "low" | "normal" | "idle";
const PRIO: Record<Priority, { nice: number; props: string[] }> = {
  normal: { nice: 0, props: [] },
  low: { nice: 10, props: ["CPUWeight=20", "IOWeight=20"] },
  idle: { nice: 19, props: ["CPUWeight=idle", "IOWeight=1"] },
};

/** "low" | "normal" | "idle" (anything else, or nothing: undefined = leave the priority alone). */
export function parsePriority(v: unknown): Priority | undefined {
  if (v === undefined || v === "") return undefined;
  if (v === "low" || v === "normal" || v === "idle") return v;
  throw new Error(`invalid agent_priority: ${String(v)} (low | normal | idle)`);
}

/** V8 heap (MB) for node tools an agent runs under `cap` bytes: the cap covers the whole tree, so leave 1 GB for the
 * agent itself and non-heap memory, or half the cap when it is small. undefined = no cap, leave node alone. */
export function heapMB(cap: number | undefined): number | undefined {
  if (cap === undefined) return undefined;
  const mb = cap / 2 ** 20;
  return Math.floor(Math.max(mb / 2, mb - 1024));
}

/** NODE_OPTIONS with --max-old-space-size set to `mb` (an existing one is replaced; other flags are kept). */
export function withHeap(nodeOptions: string | undefined, mb: number | undefined): string | undefined {
  if (mb === undefined) return nodeOptions;
  const rest = (nodeOptions ?? "").replace(/--max-old-space-size(=|\s+)\S+/g, "").trim().replace(/\s+/g, " ");
  return `${rest ? `${rest} ` : ""}--max-old-space-size=${mb}`;
}

/** systemd-run -p arguments for a priority. */
export const priorityProps = (p: Priority | undefined): string[] => (p ? PRIO[p].props : []).flatMap((x) => ["-p", x]);

/** Lower the started command's priority, never raise it (orq itself may already run niced); no-op for
 * normal/undefined; a gone process or a denied call is ignored. */
export function applyPriority(pid: number | undefined, p: Priority | undefined): void {
  if (!pid || !p || PRIO[p].nice === 0) return;
  try { if (getPriority(pid) < PRIO[p].nice) setPriority(pid, PRIO[p].nice); } catch { /* exited already, or not allowed */ }
}

/** "4G", "512M", "1.5G", "off" → bytes (undefined = no cap). */
export function parseSize(s: string | number | undefined): number | undefined {
  if (s === undefined || s === "" || s === "off" || s === false as unknown) return undefined;
  if (typeof s === "number") return s;
  const r = /^(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?$/i.exec(s.trim());
  if (!r) throw new Error(`invalid size: ${s} (e.g. 4G, 512M, off)`);
  return Math.round(Number(r[1]) * 1024 ** "BKMGT".indexOf((r[2] || "B").toUpperCase()));
}

let kernelOk: boolean | undefined;
export function hasKernelCap(): boolean {
  if (process.platform !== "linux") return false;
  kernelOk ??= spawnSync("systemd-run", ["--user", "--scope", "-q", "--", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  return kernelOk;
}

// systemd-run expands ${...} in its arguments (the prompt!) unless told not to; the flag exists in systemd >= 254.
let noExpand: string[] | undefined;
const noExp = () => noExpand ??= /--expand-environment/.test(spawnSync("systemd-run", ["--help"], { encoding: "utf8" }).stdout ?? "")
  ? ["--expand-environment=no"] : [];

export function resolveMode(mode: MemMode, cap: number | undefined): "kernel" | "watchdog" | "off" {
  if (cap === undefined || mode === "off") return "off";
  if (mode === "kernel" || (mode === "auto" && hasKernelCap())) return "kernel";
  return "watchdog";
}

const LIST: [string, string[]] = process.platform === "win32"
  ? ["powershell", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate | ForEach-Object "
    + "{ $c = if ($_.KernelModeTime -ne $null -and $_.UserModeTime -ne $null) { $_.KernelModeTime + $_.UserModeTime } else { '-' }; "
    + "$b = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks } else { '-' }; "
    + "\"$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize) $c $b\" }"]]
  : process.platform === "darwin"
  ? ["ps", ["-A", "-o", "pid=,ppid=,rss=,time="]]
  : ["ps", ["-A", "-o", "pid=,ppid=,rss="]];

/** ppid, memory (bytes), and CPU (clock ticks, 1/100 s) when it could be read from the table itself: macOS (`ps
 *  time=`) and Windows (CIM `KernelModeTime + UserModeTime`); Linux reads CPU separately, from /proc (see src/cpu.ts).
 *  `created` is Windows only: creation time in 100 ns ticks, null when it could not be read. As a double it is rounded
 *  to ~2 µs, which never reverses the order of two times. */
export type ProcEntry = [ppid: number, mem: number, ticks?: number, created?: number | null];
export type ProcTable = Map<number, ProcEntry>;

/** pid → [ppid, bytes, ticks?, created?] for every process (ps on Linux/macOS, CIM on Windows). */
export function processTable(): ProcTable {
  return parseTable(spawnSync(LIST[0], LIST[1], { encoding: "utf8", timeout: 15_000 }).stdout ?? "");
}

/** Same, without blocking: PowerShell takes seconds on Windows and the watchdog must keep running meanwhile. */
export function processTableAsync(): Promise<ProcTable> {
  return new Promise((res) => execFile(LIST[0], LIST[1], { encoding: "utf8", timeout: 15_000 },
    (_e, out) => res(parseTable(out ?? ""))));
}

/** ps "time=" field, "[[dd-]hh:]mm:ss[.cc]", to clock ticks (1/100 s); undefined for an empty/unreadable field. */
export function parseCpuTime(s: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return undefined;
  const days = Number(m[1] ?? 0), hours = Number(m[2] ?? 0), mins = Number(m[3]), secs = Number(m[4]);
  const cs = Number((m[5] ?? "0").padEnd(2, "0").slice(0, 2));
  return (((days * 24 + hours) * 60 + mins) * 60 + secs) * 100 + cs;
}

/** Windows CIM's KernelModeTime + UserModeTime (100 ns units) to clock ticks (1/100 s); undefined for the "-"
 *  sentinel the table command emits when a protected process won't give up those fields. */
export function parseWindowsTicks(raw: string): number | undefined {
  if (raw === "-" || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n / 100_000) : undefined;
}

/** Windows creation time (100 ns ticks); null for the "-" sentinel or anything else that is not a time. */
function parseCreated(raw: string | undefined): number | null {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Pure parser for a process-table listing, for any platform's text (the live table always uses its own). */
export function parseTable(text: string, platform: NodeJS.Platform = process.platform): ProcTable {
  const t: ProcTable = new Map();
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    const pid = Number(f[0]), ppid = Number(f[1]);
    if (!pid) continue;
    if (platform === "win32") t.set(pid, [ppid, Number(f[2]), parseWindowsTicks(f[3] ?? "-"), parseCreated(f[4])]);
    else if (platform === "darwin") t.set(pid, [ppid, Number(f[2]) * 1024, f[3] === undefined ? undefined : parseCpuTime(f[3])]);
    else t.set(pid, [ppid, Number(f[2]) * 1024]);
  }
  return t;
}

/**
 * `root` and all its descendants. Windows keeps the ppid of a parent that exited and reuses pids, so there a process
 * created before its supposed parent is not its child (GH-440). When either time is unknown the link is not followed,
 * except from `root`: such a child counts, but its own children don't, so it can't bring in an unrelated tree.
 */
export function treePids(root: number, table: ProcTable = processTable()): number[] {
  const kids = new Map<number, number[]>();
  for (const [pid, [ppid]] of table) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  const seen = new Set<number>([root]), todo = [root];
  while (todo.length) {
    const p = todo.pop()!, parentAt = table.get(p)?.[3];
    for (const kid of kids.get(p) ?? []) {
      if (seen.has(kid)) continue;
      const at = table.get(kid)![3];
      const noTimes = at === undefined; // Linux, macOS: the ppid is always current
      const known = at != null && parentAt != null;
      if (!noTimes && (known ? at < parentAt : p !== root)) continue;
      seen.add(kid);
      if (noTimes || known) todo.push(kid);
    }
  }
  return [...seen];
}

/** Total memory of `root` and all its descendants. */
export function treeMem(root: number, table: ProcTable = processTable()): number {
  return treePids(root, table).reduce((t, p) => t + (table.get(p)?.[1] ?? 0), 0);
}

/** What the watchdog saw when it killed a tree for memory: bytes used, the cap, and the tree's processes. */
export interface MemKill { used: number; cap: number; count: number; largest: { pid: number; mem: number }[] }

/** Memory reading of `root`'s tree against `cap`, with its 3 largest processes. */
export function memReading(root: number, cap: number, table: ProcTable): MemKill {
  const procs = treePids(root, table).filter((pid) => table.has(pid)).map((pid) => ({ pid, mem: table.get(pid)![1] }));
  return { used: treeMem(root, table), cap, count: procs.length, largest: procs.sort((a, b) => b.mem - a.mem).slice(0, 3) };
}

const gb = (b: number) => `${(b / 2 ** 30).toFixed(1)} GB`;
const mb = (b: number) => `${Math.round(b / 2 ** 20)}MB`;

/** The kill's reason as a sentence, for logs. */
export const memKillText = (k: MemKill): string =>
  `memory ${gb(k.used)} over the cap (${gb(k.cap)}), ${k.count} processes, largest: `
  + `${k.largest.map((p) => `pid ${p.pid} ${mb(p.mem)}`).join(", ")}: killing the process tree`;

/** The kill's reason as one `.done` field, with no whitespace so it stays readable unencoded. */
export const memKillField = (k: MemKill): string => doneField("memory",
  `used:${mb(k.used)},cap:${mb(k.cap)},processes:${k.count},largest:${k.largest.map((p) => `${p.pid}:${mb(p.mem)}`).join("+")}`);

/** An exit code of 128+signal (137 = SIGKILL): the process was killed, it did not finish. */
export const killedRc = (rc: number | undefined) => rc !== undefined && rc > 128 && rc <= 128 + 64;

/** "status=ok rc=137" (written before `killed` existed) is a kill, not a success: the status a done line really means. */
export function doneStatus(line: string): string | undefined {
  const st = /\bstatus=(\S+)/.exec(line)?.[1], rc = /\brc=(\d+)/.exec(line)?.[1];
  return st === "ok" && killedRc(rc === undefined ? undefined : Number(rc)) ? "killed" : st;
}

/** "key=value" for a whitespace-delimited `.done` line; percent-encodes the value only when it has whitespace. */
export function doneField(key: string, value: string | number): string {
  const v = String(value);
  return `${key}=${/\s/.test(v) ? encodeURIComponent(v) : v}`;
}

/** Decodes a value a `.done` line carries as `key=<value>` (plain or percent-encoded), for display. */
export function readDoneField(line: string, key: string): string | undefined {
  const v = new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(line)?.[1];
  if (v === undefined) return undefined;
  try { return decodeURIComponent(v); } catch { return v; }
}

/** Encode denied commands for a whitespace-delimited `.done` key=value field. */
export function encodeDeniedCommands(commands: string[]): string {
  return encodeURIComponent(JSON.stringify(commands));
}

/** Decode the `denied=` value stored in `.done`, returning no commands for malformed or absent values. */
export function decodeDeniedCommands(line: string): string[] {
  const value = /(?:^|\s)denied=(\S+)/.exec(line)?.[1];
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value));
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

/** Replace the encoded denied field with a readable, single-line summary. */
export function readableDeniedField(line: string): string {
  const commands = decodeDeniedCommands(line);
  const without = line.replace(/(?:^|\s)denied=\S+/, "");
  if (!commands.length) return without;
  const readable = commands.map((command) => {
    const oneLine = command.replace(/^denied: /, "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    return oneLine.length > 180 ? `${oneLine.slice(0, 177)}...` : oneLine;
  }).join("; ");
  return `${without} denied: ${readable}`;
}

/** The pids to end on Windows for `root`: its tree, or `root` alone when the table is empty or doesn't list it. */
export const killPids = (root: number, table: ProcTable): number[] => table.has(root) ? treePids(root, table) : [root];

/** Ends `pid` and its descendants. Windows: not `taskkill /T`, which follows stale parent ids; `table` saves reading
 *  the process table again (slow there) when the caller has a fresh one. */
export function killTree(pid: number, group = true, table?: ProcTable): void {
  if (process.platform === "win32")
    spawnSync("taskkill", ["/F", ...killPids(pid, table ?? processTable()).flatMap((p) => ["/PID", String(p)])], { stdio: "ignore" });
  else if (group) try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  else for (const p of treePids(pid)) try { process.kill(p, "SIGKILL"); } catch { /* gone */ } // no group of its own
}

export interface RunOpts {
  cap?: number; swap?: number; mode?: MemMode; unit?: string; intervalMs?: number; timeoutMs?: number; cwd?: string; priority?: Priority;
  stdio?: StdioOptions; env?: NodeJS.ProcessEnv; onSpawn?: (c: ChildProcess) => void;
  onTimeout?: () => void;
  onMemKill?: (k: MemKill) => void; // the watchdog killed the tree (a kernel cap reports nothing)
  quote?: boolean; // Windows: keep each argument intact (a native program starts without a shell, a .cmd shim gets quoted arguments) instead of passing a command line as is
  tty?: boolean; // an interactive screen (-T): stays in the terminal's session; the watchdog kills its tree pid by pid
  onError?: (e: NodeJS.ErrnoException) => void; // the command could not start (E2BIG, ENOENT, EACCES...): rc is SPAWN_FAILED
}

/** Exit code when the command never started (spawn threw or emitted "error"). */
export const SPAWN_FAILED = 127;

/** Node throws some spawn errors synchronously (E2BIG, EINVAL...) and emits others (ENOENT): one path for both. */
function startFailed(e: unknown, o: RunOpts): Promise<number> {
  const err = e as NodeJS.ErrnoException;
  console.error(`orq: ${err.message}`);
  o.onError?.(err);
  return Promise.resolve(SPAWN_FAILED);
}

/** cmd.exe quoting for one argument (only used when Windows needs a shell). */
export const winQuote = (a: string) => /[\s"&|<>^%()]/.test(a) || a === "" ? `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : a;

/**
 * Full path of the first PATH/PATHEXT match for a bare command name on Windows, or undefined (no match, or `cmd` is
 * already a path). `env` and `cwd` are the ones the child will get.
 */
export function resolveCommand(cmd: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | undefined {
  if (!cmd || /[\\/:]/.test(cmd)) return undefined;
  // Of two spellings of a name (Path, PATH), Node gives the child the first in sort order.
  const get = (name: string) => env[Object.keys(env).sort().find((k) => k.toUpperCase() === name) ?? name];
  const exts = (get("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const names = [...(extname(cmd) ? [cmd] : []), ...exts.map((e) => cmd + e)];
  for (const d of (get("PATH") ?? "").replace(/"/g, "").split(";")) if (d)
    for (const n of names) {
      const file = resolvePath(cwd, d, n);
      // lstat: existsSync is false for the Microsoft Store's app aliases, which do start.
      try { if (!lstatSync(file).isDirectory()) return file; } catch { /* not here */ }
    }
  return undefined;
}

/**
 * Does Windows start `cmd` through cmd.exe? `ext` is the extension of what resolveCommand found (undefined = nothing).
 * A path other than an .exe always does. Shared by runCapped and `orq agent`'s size check, so they can't disagree.
 */
export const viaCmdExe = (cmd: string, ext?: string): boolean =>
  !/\.exe$/i.test(cmd) && (/[\\/:]/.test(cmd) || !/^\.(exe|com)$/i.test(ext ?? ""));

/** Run `cmd args` with stdio inherited, under the cap; resolves to the exit code (137 = killed for memory). */
export function runCapped(cmd: string, args: string[], o: RunOpts = {}): Promise<number> {
  const mode = resolveMode(o.mode ?? "auto", o.cap);
  const env = o.cwd ? pwdEnv(o.env ?? process.env, o.cwd) : o.env;
  if (mode === "kernel") {
    const sd = ["--user", "--scope", "-q", ...noExp(), ...(o.unit ? [`--unit=${o.unit}`] : []), "-p", `MemoryMax=${o.cap}`,
      ...(o.swap !== undefined ? ["-p", `MemorySwapMax=${o.swap}`] : []), ...priorityProps(o.priority), "--", cmd, ...args];
    let c: ChildProcess;
    try { c = spawn("systemd-run", sd, { stdio: o.stdio ?? "inherit", cwd: o.cwd, env }); } catch (e) { return startFailed(e, o); }
    applyPriority(c.pid, o.priority); // --scope execs the command in this same process
    o.onSpawn?.(c);
    return timedWait(c, o);
  }
  const win = process.platform === "win32";
  // Own process group on Linux/macOS, so the whole tree can be killed at once (not for a screen: it needs the terminal).
  // Windows: with `quote`, a shell only for what is not a native program (.cmd/.bat shims: npx, claude…); without it,
  // for everything but an explicit .exe.
  const found = win && o.quote ? resolveCommand(cmd, env, o.cwd) : undefined;
  const shell = win && viaCmdExe(cmd, found && extname(found)), q = shell && o.quote;
  const file = found && !shell && !/\.exe$/i.test(cmd) ? found : cmd;
  let child: ChildProcess;
  try {
    child = spawn(q ? winQuote(cmd) : file, q ? args.map(winQuote) : args,
      { stdio: o.stdio ?? "inherit", cwd: o.cwd, env, detached: !win && !o.tty, shell });
  } catch (e) { return startFailed(e, o); }
  applyPriority(child.pid, o.priority);
  o.onSpawn?.(child);
  if (mode === "off" || !child.pid) return timedWait(child, o);
  const fwd = (sig: NodeJS.Signals) => () => { try { process.kill(-child.pid!, sig); } catch { child.kill(sig); } };
  const onInt = fwd("SIGINT"), onTerm = fwd("SIGTERM");
  if (!win && !o.tty) { process.on("SIGINT", onInt); process.on("SIGTERM", onTerm); }
  let killed = false, sampling = false;
  const timer = setInterval(async () => {
    if (sampling || killed) return; // a slow sample (Windows) never overlaps the next
    sampling = true;
    const table = await processTableAsync();
    sampling = false;
    if (child.exitCode !== null || child.signalCode !== null) return; // ended meanwhile: its pid may be another process now
    const reading = memReading(child.pid!, o.cap!, table);
    if (reading.used > o.cap! && !killed) {
      killed = true;
      console.error(`orq: ${memKillText(reading)}`);
      killTree(child.pid!, !o.tty, table);
      o.onMemKill?.(reading);
    }
  }, o.intervalMs ?? 1000);
  return timedWait(child, o).then((code) => {
    clearInterval(timer);
    process.off("SIGINT", onInt); process.off("SIGTERM", onTerm);
    return killed ? 137 : code;
  });
}

const wait = (c: ChildProcess, o: RunOpts = {}) => new Promise<number>((res) => {
  c.on("error", (e) => { startFailed(e, o).then(res); });
  c.on("exit", (code, sig) => res(code ?? (sig ? 128 + 9 : 1)));
});

/** Resolve on the timeout even when a descendant keeps the child's output pipes open. */
function timedWait(c: ChildProcess, o: RunOpts): Promise<number> {
  if (!o.timeoutMs || o.timeoutMs <= 0) return wait(c, o);
  const timeoutMs = Math.min(o.timeoutMs, 2 ** 31 - 1);
  return new Promise<number>((resolve) => {
    let expired = false, settled = false, grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      expired = true;
      o.onTimeout?.();
      if (c.pid) {
        // Kill descendants first; kernel-cap children may not have their own process group.
        killTree(c.pid, false);
        if (!o.tty && process.platform !== "win32") killTree(c.pid, true); // Windows has no groups: already done
      }
      grace = setTimeout(() => finish(124), 2000);
    }, timeoutMs);
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      if (expired) { c.stdout?.destroy(); c.stderr?.destroy(); }
      c.off("exit", onExit); c.off("error", onError);
      resolve(expired ? 124 : code);
    };
    const onExit = (code: number | null, sig: NodeJS.Signals | null) => finish(code ?? (sig ? 128 + 9 : 1));
    const onError = (e: NodeJS.ErrnoException) => { startFailed(e, o).then(finish); };
    c.once("exit", onExit);
    c.once("error", onError);
  });
}
