import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";

import { getBridge } from "../bridge.js";
import { XTERM_LIGHT_THEME } from "../theme.js";

interface TerminalPanelProps {
  sessionId: string | null;
  repoPath: string | null;
}

/**
 * The columns and rows that fit `container`, from the size xterm drew its current grid at. Null before xterm has
 * drawn (no cell size yet) or while the container has no room.
 */
function gridThatFits(term: Terminal, container: HTMLElement): { cols: number; rows: number } | null {
  const screen = container.querySelector<HTMLElement>(".xterm-screen");
  const viewport = container.querySelector<HTMLElement>(".xterm-viewport");
  if (screen === null) return null;
  const drawn = screen.getBoundingClientRect();
  const cellWidth = drawn.width / term.cols;
  const cellHeight = drawn.height / term.rows;
  if (!(cellWidth > 0) || !(cellHeight > 0)) return null;
  const style = getComputedStyle(container);
  const scrollbar = viewport === null ? 0 : viewport.offsetWidth - viewport.clientWidth;
  const width = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - scrollbar;
  const height = container.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const cols = Math.floor(width / cellWidth);
  const rows = Math.floor(height / cellHeight);
  return cols >= 2 && rows >= 1 ? { cols, rows } : null;
}

export function TerminalPanel(props: TerminalPanelProps) {
  const bridge = getBridge();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const sessionRef = useRef(props.sessionId);
  sessionRef.current = props.sessionId;

  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      theme: XTERM_LIGHT_THEME,
      convertEol: true,
      scrollback: 5000,
      cursorBlink: true,
    });
    termRef.current = term;
    term.open(containerRef.current);

    const offData = bridge.on("terminal:data", (payload) => {
      if (payload.sessionId === sessionRef.current) {
        term.write(payload.data);
      }
    });

    const offInput = term.onData((data) => {
      const sessionId = sessionRef.current;
      if (sessionId) void bridge.terminal.input(sessionId, data);
    });

    const offResize = term.onResize(({ cols, rows }) => {
      const sessionId = sessionRef.current;
      if (sessionId) void bridge.terminal.resize(sessionId, cols, rows);
    });

    // The grid follows the panel: every row is on screen and the shell wraps at the panel's width.
    const container = containerRef.current;
    const fit = (): void => {
      const grid = gridThatFits(term, container);
      if (grid !== null && (grid.cols !== term.cols || grid.rows !== term.rows)) term.resize(grid.cols, grid.rows);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(container);
    fit();

    return () => {
      observer.disconnect();
      offData();
      offInput.dispose();
      offResize.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [bridge]);

  // Session switches: clear the buffer and refetch the new session's
  // scrollback instead of showing the previous session's output.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.reset();
    if (props.sessionId) {
      // This session's shell has not heard the panel's size: onResize fires only when the grid changes.
      void bridge.terminal.resize(props.sessionId, term.cols, term.rows);
      void bridge.terminal
        .getScrollback(props.sessionId, 500)
        .then((lines) => {
          term.write(lines.join("\r\n"));
        })
        .catch((error: unknown) => {
          console.error("failed to fetch terminal scrollback", error);
        });
    }
  }, [bridge, props.sessionId]);

  return (
    <section className="terminal-panel">
      <div className="terminal-header">
        <span>Terminal{props.repoPath ? ` — ${props.repoPath}` : ""}</span>
        {!props.sessionId && (
          <span className="dim">No active session; the PTY starts with the first task.</span>
        )}
      </div>
      <div className="terminal-container" ref={containerRef} />
    </section>
  );
}
