import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { AgentInstructionStatePayload } from "../../shared/api.js";
import type { DebugNarratorCallsPayload } from "../../shared/local-channels.js";
import type {
  LocalTelemetryEvent,
  StoredEventSummary,
} from "../../shared/local-channels.js";
import { getBridge } from "../bridge.js";
import { narratorAvailabilityLabel, narratorCallRow } from "./narrator-format.js";

type DebugTab = "events" | "jev" | "narrator" | "logs" | "telemetry" | "instructions";

interface DebugPanelProps {
  sessionId: string | undefined;
  onClose: () => void;
}

/** How many of a session's newest stored events the Events tab lists. */
const EVENTS_SHOWN = 200;
/** The Logs tab reads this many of the newest agent events. */
const LOG_EVENTS_READ = 500;
/** While the agent works, the Events tab reads the store again at most this often. */
const EVENTS_REFRESH_MS = 1000;

/**
 * The Inspect panel: a modal dialog. The browser moves focus into it, keeps the page behind it inert, closes it on
 * Escape and returns focus to the Inspect button.
 */
export function DebugPanel(props: DebugPanelProps) {
  const [tab, setTab] = useState<DebugTab>("events");
  const dialog = useRef<HTMLDialogElement>(null);

  // A layout effect: its cleanup closes the dialog while it is still in the document, which returns focus.
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element === null) return undefined;
    element.showModal();
    return () => element.close();
  }, []);

  // Window capture phase runs before the viewer's KeyboardLayer (window, bubble phase), so a key typed while the
  // dialog is open never drives the viewer behind it. Typing, Tab and Escape are default actions and still work;
  // App's own shortcuts listen in this phase too and still run.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => event.stopPropagation();
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const tabs: { id: DebugTab; label: string }[] = [
    { id: "events", label: "Events" },
    { id: "jev", label: "Jev" },
    { id: "narrator", label: "Narrator" },
    { id: "logs", label: "Logs" },
    { id: "telemetry", label: "Telemetry" },
    { id: "instructions", label: "Instructions" },
  ];

  return (
    <dialog
      ref={dialog}
      className="debug-panel"
      aria-label="Inspect"
      // The close event arrives a task after close(). One left over from an effect cleanup that React ran and then
      // undid (development double-mount) finds the dialog open again and is not the person closing it.
      onClose={(event) => {
        if (!event.currentTarget.open) props.onClose();
      }}
    >
      <div className="debug-header">
        <div className="debug-tabs">
          {tabs.map((entry) => (
            <button
              key={entry.id}
              type="button"
              aria-pressed={tab === entry.id}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </div>
      <div className="debug-body">
        {tab === "events" && <EventsTab sessionId={props.sessionId} />}
        {tab === "jev" && <JevTab sessionId={props.sessionId} />}
        {tab === "narrator" && <NarratorTab />}
        {tab === "logs" && <LogsTab sessionId={props.sessionId} />}
        {tab === "telemetry" && <TelemetryTab sessionId={props.sessionId} />}
        {tab === "instructions" && <InstructionsTab sessionId={props.sessionId} />}
      </div>
    </dialog>
  );
}

function EventsTab({ sessionId }: { sessionId: string | undefined }) {
  const bridge = getBridge();
  const [events, setEvents] = useState<StoredEventSummary[] | null>(null);
  const [liveCount, setLiveCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      void bridge.debug
        .listEvents(sessionId, EVENTS_SHOWN)
        .then((list) => {
          if (!cancelled) setEvents(list);
        })
        .catch((error: unknown) => {
          console.error("failed to list events", error);
        });
    };
    refresh();
    const offAgent = bridge.on("agent:event", (event) => {
      if (sessionId && event.sessionId !== sessionId) return;
      setLiveCount((n) => n + 1);
      // The list follows the session: one read after a burst of events, not one per event.
      timer ??= setTimeout(() => {
        timer = null;
        refresh();
      }, EVENTS_REFRESH_MS);
    });
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      offAgent();
    };
  }, [bridge, sessionId]);

  if (!events) return <p className="dim">Loading events…</p>;
  if (events.length === 0) return <p className="dim">No events yet.</p>;
  // seq counts a session's events from 1, so the newest row's seq is how many are stored.
  const stored = events[events.length - 1]?.seq ?? events.length;
  return (
    <div>
      <p>
        {events.length >= EVENTS_SHOWN && stored > events.length
          ? `Latest ${events.length} of ${stored} stored events`
          : `${events.length} stored events`}{" "}
        ({liveCount} live since open).
      </p>
      <table className="debug-table">
        <thead>
          <tr>
            <th>seq</th>
            <th>type</th>
            <th>ts</th>
            <th>summary</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => (
            <tr key={event.id}>
              <td>{event.seq}</td>
              <td>{event.type}</td>
              <td>{event.ts}</td>
              <td>{summarizeEvent(event)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function summarizeEvent(event: StoredEventSummary): string {
  const payload = event.payload as Record<string, unknown>;
  if (event.type === "agent_event") {
    return `${String(payload["type"] ?? "")}`;
  }
  if (event.type === "evidence_fact") {
    return `${String(payload["type"] ?? "")} ${String(payload["path"] ?? payload["file"] ?? payload["manifest"] ?? payload["command"] ?? "")}`;
  }
  if (event.type === "change_unit") {
    return String(payload["title"] ?? "");
  }
  if (event.type === "decision") {
    return `${String(payload["title"] ?? "")} [${String(payload["status"] ?? "")}]`;
  }
  if (event.type === "jev_decision") {
    return `${String(payload["clientKind"] ?? "")} conf=${String(payload["confidence"] ?? "")}`;
  }
  if (event.type === "validation") {
    return `${String(payload["command"] ?? "")} ${String(payload["status"] ?? "")}`;
  }
  if (event.type === "ui_snapshot") {
    return String(payload["surfaceId"] ?? "");
  }
  return "";
}

function JevTab({ sessionId }: { sessionId: string | undefined }) {
  const bridge = getBridge();
  const [decisions, setDecisions] = useState<Record<string, unknown>[] | null>(null);
  const [liveCount, setLiveCount] = useState(0);

  useEffect(() => {
    const refresh = () => {
      void bridge.debug.listJevDecisions(sessionId, 50).then(setDecisions);
    };
    refresh();
    const offJev = bridge.on("jev:debug", (payload) => {
      if (!sessionId || payload.sessionId === sessionId) {
        setLiveCount(payload.decisions.length);
      }
    });
    return () => {
      offJev();
    };
  }, [bridge, sessionId]);

  if (!decisions) return <p className="dim">Loading Jev decisions…</p>;
  if (decisions.length === 0) return <p className="dim">No Jev decisions logged yet.</p>;
  return (
    <div>
      <p>
        {decisions.length} Jev decisions stored ({liveCount} in latest push).
      </p>
      <table className="debug-table">
        <thead>
          <tr>
            <th>client</th>
            <th>confidence</th>
            <th>latency</th>
            <th>clamps</th>
            <th>unit</th>
          </tr>
        </thead>
        <tbody>
          {decisions.map((log) => (
            <tr key={String(log["id"] ?? `${String(log["inputHash"])}-${String(log["ts"])}`)}>
              <td>{String(log["clientKind"] ?? "")}</td>
              <td>{String(log["confidence"] ?? "")}</td>
              <td>{String(log["latencyMs"] ?? "")}ms</td>
              <td>{JSON.stringify(log["clamps"] ?? [])}</td>
              <td>{String(log["changeUnitId"] ?? "")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NarratorTab() {
  const bridge = getBridge();
  const [payload, setPayload] = useState<DebugNarratorCallsPayload | null>(null);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void bridge.debug
        .listNarratorCalls(50)
        .then((next) => {
          if (!cancelled) setPayload(next);
        })
        .catch(() => undefined);
    };
    refresh();
    const timer = setInterval(refresh, 2_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [bridge]);

  if (!payload) return <p className="dim">Loading narrator calls…</p>;
  const rows = payload.calls.map(narratorCallRow);
  return (
    <div>
      <p className="dim narrator-availability">{narratorAvailabilityLabel(payload.availability)}</p>
      {rows.length === 0 ? (
        <p className="dim">No narrator calls yet.</p>
      ) : (
        <table className="debug-table">
          <thead>
            <tr>
              <th>question</th>
              <th>status</th>
              <th>kept</th>
              <th>latency</th>
              <th>cost</th>
              <th>model</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{row.question}</td>
                <td>{row.status}</td>
                <td>{row.counts}</td>
                <td>{row.latency}</td>
                <td>{row.cost}</td>
                <td>{row.model}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function LogsTab({ sessionId }: { sessionId: string | undefined }) {
  const bridge = getBridge();
  const [events, setEvents] = useState<StoredEventSummary[] | null>(null);

  useEffect(() => {
    void bridge.debug
      .listEvents(sessionId, LOG_EVENTS_READ, ["agent_event"])
      .then((all) =>
        setEvents(
          all.filter(
            (event) =>
              event.type === "agent_event" &&
              (event.payload["type"] === "agent_message" ||
                event.payload["type"] === "command_completed" ||
                event.payload["type"] === "agent_failed" ||
                event.payload["type"] === "agent_completed"),
          ),
        ),
      )
      .catch((error: unknown) => {
        console.error("failed to list logs", error);
      });
  }, [bridge, sessionId]);

  if (!events) return <p className="dim">Loading logs…</p>;
  if (events.length === 0) return <p className="dim">No agent log lines yet.</p>;
  return (
    <div className="debug-logs">
      {events.map((event) => (
        <pre key={event.id}>
          {event.ts} [{String(event.payload["type"])}]{" "}
          {String(
            event.payload["text"] ??
              event.payload["command"] ??
              event.payload["error"] ??
              "",
          )}
        </pre>
      ))}
    </div>
  );
}

function TelemetryTab({ sessionId }: { sessionId: string | undefined }) {
  const bridge = getBridge();
  const [events, setEvents] = useState<LocalTelemetryEvent[] | null>(null);

  useEffect(() => {
    void bridge.debug
      .listTelemetry(sessionId, 200)
      .then(setEvents)
      .catch((error: unknown) => {
        console.error("failed to list telemetry", error);
      });
  }, [bridge, sessionId]);

  if (!events) return <p className="dim">Loading telemetry…</p>;
  if (events.length === 0) return <p className="dim">No telemetry events yet.</p>;

  return (
    <table className="telemetry-table">
      <thead>
        <tr>
          <th>type</th>
          <th>ts</th>
          <th>payload</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => (
          <tr key={event.id ?? `${event.type}-${event.ts}`}>
            <td>{event.type}</td>
            <td>{event.ts}</td>
            <td className="telemetry-payload">{JSON.stringify(event.payload)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function InstructionsTab({ sessionId }: { sessionId: string | undefined }) {
  const bridge = getBridge();
  const [pending, setPending] = useState<AgentInstructionStatePayload["pending"] | null>(null);

  useEffect(() => {
    setPending(null);
    const off = bridge.onInstructionState((payload) => {
      if (!sessionId || payload.sessionId === sessionId) {
        setPending(payload.pending);
      }
    });
    return () => {
      off();
    };
  }, [bridge, sessionId]);

  if (pending === null) {
    return <p className="dim">Waiting for instruction state…</p>;
  }
  if (pending.length === 0) {
    return <p className="dim">No pending instructions.</p>;
  }
  return (
    <table className="debug-table">
      <thead>
        <tr>
          <th>id</th>
          <th>mode</th>
          <th>createdAt</th>
          <th>text</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        {pending.map((instruction) => (
          <tr key={instruction.id}>
            <td>{instruction.id}</td>
            <td>{instruction.mode}</td>
            <td>{instruction.createdAt}</td>
            <td>{instruction.mayHaveRun ? `(may have run) ${instruction.text}` : instruction.text}</td>
            <td>
              <button
                type="button"
                onClick={() => {
                  if (sessionId) {
                    void bridge.agent.cancelInstruction(
                      sessionId,
                      instruction.id,
                    );
                  }
                }}
              >
                Cancel
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
