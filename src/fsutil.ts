import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Write via a temp file + rename, so a reader never sees a half-written file. On Windows a rename over a file
 *  another process is reading fails with EPERM/EACCES/EBUSY for a moment, so it is retried briefly. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  for (let attempt = 1; ; attempt++) {
    try { renameSync(tmp, path); return; } catch (e) {
      if (process.platform !== "win32" || !BUSY.has((e as NodeJS.ErrnoException).code ?? "") || attempt >= 20) {
        rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
    }
  }
}
