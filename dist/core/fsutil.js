import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 5_000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
function unlinkWithRetry(p) {
    for (let attempt = 0;; attempt++) {
        try {
            unlinkSync(p);
            return;
        }
        catch (err) {
            const code = err.code;
            if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 15) {
                Atomics.wait(SLEEP_CELL, 0, 0, 5);
                continue;
            }
            return; /* already reclaimed or missing */
        }
    }
}
/** Run fn holding <path>.lock; locks older than LOCK_STALE_MS are reclaimed from crashed holders. */
export function withFileLock(path, fn) {
    const lock = `${path}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        try {
            closeSync(openSync(lock, "wx"));
            break;
        }
        catch (err) {
            const code = err.code;
            const retryable = code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY"));
            if (!retryable)
                throw err;
        }
        try {
            if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
                unlinkSync(lock);
                continue;
            }
        }
        catch { /* lock vanished or unreadable — fall through to the deadline check */ }
        if (Date.now() > deadline)
            throw new Error(`timed out waiting for lock ${lock}`);
        Atomics.wait(SLEEP_CELL, 0, 0, 2);
    }
    try {
        return fn();
    }
    finally {
        unlinkWithRetry(lock);
    }
}
/**
 * Atomic content write: write to a temp sibling, then rename over the target.
 * rename(2) is atomic on POSIX — a concurrent reader never sees a torn file
 * (two harness sessions can run install/audit at the same time).
 */
export function atomicWriteFileSync(path, data) {
    // Resolve symlinks first: renaming over the link itself would replace it with a regular file.
    const real = existsSync(path) ? realpathSync(path) : path;
    const mode = existsSync(real) ? statSync(real).mode & 0o777 : undefined;
    const tmp = `${real}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    let committed = false;
    try {
        const fd = openSync(tmp, "wx", mode ?? 0o666);
        try {
            writeFileSync(fd, data, "utf-8");
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        if (mode !== undefined && process.platform !== "win32")
            chmodSync(tmp, mode); // umask must not alter an existing file's mode
        for (let attempt = 0;; attempt++) {
            try {
                renameSync(tmp, real);
                break;
            }
            catch (err) {
                const code = err.code;
                if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 40) {
                    Atomics.wait(SLEEP_CELL, 0, 0, 10);
                    continue;
                }
                throw err;
            }
        }
        committed = true;
    }
    finally {
        if (!committed)
            rmSync(tmp, { force: true });
    }
}
