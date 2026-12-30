import { describe, expect, it, vi } from "vitest";

const spawned: { cols: number; rows: number; resize: ReturnType<typeof vi.fn> }[] = [];

vi.mock("node-pty", () => ({
  spawn: (_file: string, _args: string[], options: { cols: number; rows: number }) => {
    const pty = {
      cols: options.cols,
      rows: options.rows,
      resize: vi.fn(),
      onData: () => undefined,
      onExit: () => undefined,
      write: () => undefined,
      kill: () => undefined,
    };
    spawned.push(pty);
    return pty;
  },
}));

const { TerminalManager } = await import("./terminal-manager.js");

describe("TerminalManager size", () => {
  it("starts the shell at the size the window reported before the shell existed", () => {
    const manager = new TerminalManager(() => undefined);
    manager.resize("sess_a", 132, 14);
    manager.ensure("sess_a", { cwd: "/tmp" });
    expect(spawned.at(-1)).toMatchObject({ cols: 132, rows: 14 });

    manager.resize("sess_a", 100, 20);
    expect(spawned.at(-1)?.resize).toHaveBeenCalledWith(100, 20);

    // A session the window never showed still starts at the default grid.
    manager.ensure("sess_b", { cwd: "/tmp" });
    expect(spawned.at(-1)).toMatchObject({ cols: 80, rows: 24 });
  });
});
