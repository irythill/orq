import { linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** Create `path` with `text`, exclusively and atomically: false (no-op) when it already exists. The content is
 *  written to a temp file first and only linked under its final name once complete, so a reader of `path` never
 *  sees a partial write and a racing second writer always loses (EEXIST), never overwrites. On Windows a transient
 *  share violation on the link is retried briefly, same as writeAtomic. */
export function createExclusive(path: string, text: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, text, "utf8");
  try {
    for (let attempt = 1; ; attempt++) {
      try { linkSync(tmp, path); return true; } catch (e) {
        const err = e as NodeJS.ErrnoException;
        if (err.code === "EEXIST") return false;
        if (process.platform !== "win32" || !BUSY.has(err.code ?? "") || attempt >= 20) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
      }
    }
  } finally { rmSync(tmp, { force: true }); }
}
