import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** The process holding a Codex thread's writer lock. */
export interface LockHolder {
  pid: number;
  command: string;
}

export interface LockSystem {
  readFile(path: string): Promise<string>;
  stat(path: string): Promise<{ dev: number; ino: number }>;
}

const system: LockSystem = {
  readFile: (path) => readFile(path, "utf8"),
  stat: (path) => stat(path),
};

/**
 * Codex lets one process write a thread: it holds an exclusive flock on
 * `$CODEX_HOME/thread-writer-locks/<thread>.lock` while the thread is loaded. This finds that
 * process through Linux's `/proc/locks`; `undefined` where that is unavailable, `null` when no
 * process holds the lock.
 */
export async function threadLockHolder(
  codexHome: string,
  threadId: string,
  fs: LockSystem = system,
): Promise<LockHolder | null | undefined> {
  let locks: string;
  try {
    locks = await fs.readFile("/proc/locks");
  } catch {
    return undefined;
  }
  let file: { dev: number; ino: number };
  try {
    file = await fs.stat(join(codexHome, "thread-writer-locks", `${threadId}.lock`));
  } catch {
    return null;
  }
  // Linux encodes the device as major in bits 8-19 and 44-63, minor in bits 0-7 and 20-43.
  const major = (file.dev >> 8) & 0xfff;
  const minor = (file.dev & 0xff) | ((file.dev >> 12) & 0xfff00);
  for (const line of locks.split("\n")) {
    const match = /^\d+:\s+FLOCK\s+\S+\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/.exec(
      line,
    );
    if (!match) continue;
    const [, pid, devMajor, devMinor, inode] = match;
    if (
      Number(inode) !== file.ino ||
      Number.parseInt(devMajor ?? "", 16) !== major ||
      Number.parseInt(devMinor ?? "", 16) !== minor
    )
      continue;
    let command = "";
    try {
      command = (await fs.readFile(`/proc/${pid}/cmdline`)).replace(/\0+$/, "").replace(/\0/g, " ");
    } catch {}
    return { pid: Number(pid), command };
  }
  return null;
}

/** Whether the holder is Codex's shared daemon, which terminals and Paseo join over its socket. */
export function isSharedDaemon(holder: LockHolder): boolean {
  return /\bapp-server\b.*--listen\s+unix:\/\//.test(holder.command);
}

/** A `/status` line naming the thread's writer; `undefined` where it cannot be determined. */
export function describeLockHolder(holder: LockHolder | null | undefined): string | undefined {
  if (holder === undefined) return undefined;
  if (holder === null) return "Writer: no Codex process has the thread open";
  if (isSharedDaemon(holder))
    return `Writer: the shared Codex daemon (pid ${holder.pid}); terminals must join through it`;
  return `Writer: pid ${holder.pid} (${holder.command || "unknown"}), not the shared Codex daemon; close the thread there before Paseo or a daemon-backed terminal can continue it`;
}
