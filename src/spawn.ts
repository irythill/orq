/**
 * Child processes for all of `src/`: Node's `spawn`, `spawnSync`, `execFile` and `execFileSync` with
 * `windowsHide: true` by default. On Windows a process without a console (a detached runner) gets a new visible
 * console window for every console program it starts without that option. The other systems ignore it.
 */
import {
  execFile as nodeExecFile, execFileSync as nodeExecFileSync, spawn as nodeSpawn, spawnSync as nodeSpawnSync,
} from "node:child_process";
import { promisify } from "node:util";

export type { ChildProcess, StdioOptions } from "node:child_process";

/** The arguments of a `(file, args?, options?, callback?)` call with `windowsHide` defaulted to true. Arguments of a
 *  wrong type stay as they are, so Node reports them. */
function hidden(call: unknown[]): unknown[] {
  const out = [...call];
  // As in Node, `args` may be left out: the options, or the callback, then come second.
  const at = Array.isArray(call[1]) || call[1] == null ? 2 : 1;
  const options = call[at] as { windowsHide?: boolean } | null | undefined;
  if (typeof options === "function") out.splice(at, 0, { windowsHide: true });
  else if (options == null || typeof options === "object") out[at] = { ...options, windowsHide: options?.windowsHide ?? true };
  return out;
}

/** Takes a getter so the binding is read on each call: a test can mock `node:child_process` after this module loads. */
const wrap = <F>(original: () => F): F =>
  ((...call: unknown[]) => (original() as (...a: unknown[]) => unknown)(...hidden(call))) as F;

export const spawn = wrap(() => nodeSpawn);
export const spawnSync = wrap(() => nodeSpawnSync);
export const execFileSync = wrap(() => nodeExecFileSync);
export const execFile = wrap(() => nodeExecFile);
// Node's execFile carries its own promisified form, which resolves to { stdout, stderr }.
Object.defineProperty(execFile, promisify.custom, { value: wrap(() => promisify(nodeExecFile)) });
