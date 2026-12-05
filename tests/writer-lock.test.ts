import { describe, expect, it } from "vitest";
import {
  describeLockHolder,
  isSharedDaemon,
  type LockSystem,
  threadLockHolder,
} from "../src/writer-lock.js";

const threadId = "019a0000-0000-7000-8000-000000000001";
const lockPath = `/home/u/.codex/thread-writer-locks/${threadId}.lock`;
// Device fe:10 (major 254, minor 16), as Linux encodes it in stat.
const dev = (254 << 8) | 16;

function system(locks: string, commands: Record<number, string>): LockSystem {
  return {
    async readFile(path) {
      if (path === "/proc/locks") return locks;
      const pid = /^\/proc\/(\d+)\/cmdline$/.exec(path)?.[1];
      const command = pid === undefined ? undefined : commands[Number(pid)];
      if (command === undefined) throw new Error("ENOENT");
      return command;
    },
    async stat(path) {
      if (path !== lockPath) throw new Error("ENOENT");
      return { dev, ino: 6320540 };
    },
  };
}

describe("thread writer lock", () => {
  it("names the process holding a thread and tells the shared daemon from a private server", async () => {
    const locks = [
      "1: POSIX  ADVISORY  READ 7 fe:10:6320540 128 128",
      "2: FLOCK  ADVISORY  WRITE 8 fe:11:6320540 0 EOF",
      "3: FLOCK  ADVISORY  WRITE 9 fe:10:6320540 0 EOF",
      "3: -> FLOCK  ADVISORY  WRITE 10 fe:10:6320540 0 EOF",
    ].join("\n");
    const daemon = "/opt/codex\0app-server\0--listen\0unix://\0--managed-daemon\0";
    const daemonHolder = await threadLockHolder(
      "/home/u/.codex",
      threadId,
      system(locks, { 9: daemon }),
    );
    expect(daemonHolder).toEqual({
      pid: 9,
      command: "/opt/codex app-server --listen unix:// --managed-daemon",
    });
    expect(daemonHolder && isSharedDaemon(daemonHolder)).toBe(true);
    expect(describeLockHolder(daemonHolder)).toContain("the shared Codex daemon (pid 9)");

    const privateHolder = await threadLockHolder(
      "/home/u/.codex",
      threadId,
      system(locks, { 9: `codex\0resume\0${threadId}` }),
    );
    expect(privateHolder && isSharedDaemon(privateHolder)).toBe(false);
    expect(describeLockHolder(privateHolder)).toContain(
      `pid 9 (codex resume ${threadId}), not the shared Codex daemon`,
    );

    expect(await threadLockHolder("/home/u/.codex", threadId, system("", {}))).toBeNull();
    expect(await threadLockHolder("/elsewhere", threadId, system(locks, {}))).toBeNull();
    const noProc: LockSystem = {
      ...system(locks, {}),
      readFile: () => Promise.reject(new Error("ENOENT")),
    };
    expect(await threadLockHolder("/home/u/.codex", threadId, noProc)).toBeUndefined();
    expect(describeLockHolder(undefined)).toBeUndefined();
  });
});
