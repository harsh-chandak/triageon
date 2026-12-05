/**
 * Acceptance check for the `ui` unit.
 *
 *   [a-ui] app.js imports with no side effects; reduce handles every one of the
 *          five server-to-client types and ignores an unknown type without
 *          throwing; GET / through SELF serves the page and it contains the
 *          approve control, the reject control and a slot for all six workflow
 *          steps.
 *
 *   [a-ui-v2] the timeline is exhaustive over all TEN bound event kinds; a
 *          tool_call row shows the tool the model chose, its arguments and
 *          whether it worked, compactly; a correlation row shows which
 *          incidents were tied together; the fleet panel renders the
 *          commander's view, renders NOTHING when there is nothing to say, and
 *          survives a /api/fleet body whose shape it has never seen.
 *
 * This file runs inside a Workers runtime: there is no DOM and no jsdom. That
 * is the point. public/app.js cannot import from src/, so the closed sets it
 * mirrors by hand could drift from src/shared/types.ts silently - these tests
 * import BOTH sides and compare them, so drift fails the suite instead.
 */
import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";

// The unit under test. A top-level import that reaches for `document` would
// throw here, which is why module purity is a bound decision.
import {
  CLIENT_MESSAGE_TYPES,
  DEFAULT_ROOM,
  FLEET_OUTCOMES,
  FLEET_POLL_MS,
  FLEET_URL,
  IDS,
  INCIDENT_STATUSES as UI_INCIDENT_STATUSES,
  KIND_LABELS,
  SERVER_MESSAGE_TYPES,
  SEVERITIES as UI_SEVERITIES,
  TIMELINE_EVENT_KINDS as UI_TIMELINE_EVENT_KINDS,
  TOOL_LABELS,
  TOOL_NAMES,
  WORKFLOW_STEPS as UI_WORKFLOW_STEPS,
  agentSocketUrl,
  collapseWhitespace,
  decisionMessage,
  escapeHtml,
  eventKindLabel,
  fleetModel,
  fleetPanelHidden,
  humanMessage,
  initialState,
  isAwaitingApproval,
  normaliseCorrelation,
  normaliseFleet,
  normaliseToolCall,
  parseFrame,
  reduce,
  renderApprovalPrompt,
  renderConnection,
  renderError,
  renderFleetPanel,
  renderIncidentCard,
  renderTimeline,
  renderTimelineEvent,
  renderToolCall,
  renderWorkflowSteps,
  roomFromSearch,
  setConnection,
  setFleet,
  truncate
} from "../public/app.js";

// The authoritative sets, for the drift check.
import {
  INCIDENT_STATUSES,
  SEVERITIES,
  TIMELINE_EVENT_KINDS,
  WORKFLOW_STEPS
} from "../src/shared/types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const INC = "inc_m4k2p1_9f3a";
const OTHER = "inc_m4k2p2_0000";

const opened = (over: Record<string, unknown> = {}) => ({
  type: "incident-opened",
  data: {
    incidentId: INC,
    title: "checkout-api p99 at 4s",
    severity: "sev1",
    status: "triaging",
    createdAt: 1_764_000_000_000,
    ...over
  }
});

const event = (over: Record<string, unknown> = {}) => ({
  type: "timeline-event",
  data: {
    incidentId: INC,
    event: {
      id: 1,
      incidentId: INC,
      kind: "hypothesis",
      body: "Latency tracks the 14:02 deploy of checkout-api.",
      meta: null,
      createdAt: 1_764_000_001_000,
      ...((over.event as Record<string, unknown>) ?? {})
    }
  }
});

const progress = (step: string, status: string, detail?: string) => ({
  type: "workflow-progress",
  data: {
    incidentId: INC,
    workflowId: "wf_abc123",
    step,
    status,
    ...(detail === undefined ? {} : { detail })
  }
});

const statusChanged = (status: string) => ({
  type: "status-changed",
  data: { incidentId: INC, status }
});

const errorFrame = () => ({
  type: "error",
  data: { code: "UPSTREAM_FAILED", message: "The model call timed out." }
});

/** One valid frame per bound server-to-client type, for the exhaustiveness sweep. */
const ONE_OF_EACH: Record<string, unknown> = {
  "incident-opened": opened(),
  "timeline-event": event(),
  "workflow-progress": progress("collect-signals", "running"),
  "status-changed": statusChanged("awaiting_approval"),
  error: errorFrame()
};

/** A state parked at the human approval gate. */
const atGate = () => {
  let s = reduce(initialState(), opened());
  s = reduce(s, progress("await-approval", "running"));
  s = reduce(s, statusChanged("awaiting_approval"));
  return s;
};

/** The bound two-key envelope, as the page puts it on the wire. */
type Frame = { type: string; data: Record<string, unknown> };

/**
 * Assert a decisionMessage/humanMessage result was accepted and hand back the
 * frame. `message` is a human sentence on the refusal branch and a frame on the
 * accepted one, so the narrowing has to happen somewhere - it happens here.
 */
const sent = (out: { ok: boolean; message: unknown }): Frame => {
  expect(out.ok).toBe(true);
  return out.message as Frame;
};

/** Every `data-step="..."` value in a rendered step list, in document order. */
const stepsIn = (html: string) =>
  [...html.matchAll(/data-step="([^"]+)"/g)].map((m) => m[1]);

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------

describe("module purity", () => {
  it("runs in a runtime with no DOM at all", () => {
    // If this were false the purity claim below would be untested.
    expect((globalThis as { document?: unknown }).document).toBeUndefined();
  });

  it("imported without side effects, exporting pure functions", () => {
    // The import at the top of this file already happened. Reaching this line
    // is the proof: a module that touched `document` at import time would have
    // thrown before any test ran.
    expect(typeof reduce).toBe("function");
    expect(typeof renderWorkflowSteps).toBe("function");
    expect(typeof initialState).toBe("function");
  });

  it("render helpers return strings rather than writing to a document", () => {
    const s = atGate();
    for (const out of [
      renderWorkflowSteps(s),
      renderIncidentCard(s),
      renderTimeline(s),
      renderApprovalPrompt(s),
      renderConnection(s),
      renderError(s)
    ]) {
      expect(typeof out).toBe("string");
    }
  });

  it("reduce never mutates the state it was given", () => {
    const before = initialState();
    const snapshot = JSON.stringify(before);
    reduce(before, opened());
    reduce(before, event());
    reduce(before, progress("publish", "complete"));
    reduce(before, statusChanged("published"));
    reduce(before, errorFrame());
    expect(JSON.stringify(before)).toBe(snapshot);
  });
});

// ---------------------------------------------------------------------------
// Drift from src/shared/types.ts
// ---------------------------------------------------------------------------

describe("closed sets stay in step with src/shared/types.ts", () => {
  it("mirrors the six workflow step names, in the same order", () => {
    expect(UI_WORKFLOW_STEPS).toEqual([...WORKFLOW_STEPS]);
    expect(UI_WORKFLOW_STEPS).toHaveLength(6);
  });

  it("mirrors the severity, status and event-kind sets", () => {
    expect([...UI_SEVERITIES].sort()).toEqual([...SEVERITIES].sort());
    expect([...UI_INCIDENT_STATUSES].sort()).toEqual([...INCIDENT_STATUSES].sort());
    expect([...UI_TIMELINE_EVENT_KINDS].sort()).toEqual([...TIMELINE_EVENT_KINDS].sort());
  });

  it("knows exactly the five server-to-client types and three client-to-server types", () => {
    expect([...SERVER_MESSAGE_TYPES].sort()).toEqual([
      "error",
      "incident-opened",
      "status-changed",
      "timeline-event",
      "workflow-progress"
    ]);
    expect([...CLIENT_MESSAGE_TYPES].sort()).toEqual([
      "approve",
      "human-message",
      "reject"
    ]);
  });
});

// ---------------------------------------------------------------------------
// reduce(): exhaustive over five, inert on anything else
// ---------------------------------------------------------------------------

describe("reduce is exhaustive over the five server-to-client types", () => {
  for (const type of SERVER_MESSAGE_TYPES) {
    it(`handles ${type} by producing a new state`, () => {
      const before = initialState();
      const after = reduce(before, ONE_OF_EACH[type]);
      // An unhandled type falls through to `default` and returns the same
      // object, so identity is what distinguishes handled from ignored.
      expect(after).not.toBe(before);
    });
  }

  it("covers every type in the set, with no gaps in the fixture table", () => {
    expect(Object.keys(ONE_OF_EACH).sort()).toEqual([...SERVER_MESSAGE_TYPES].sort());
  });
});

describe("reduce ignores what it does not know, without throwing", () => {
  it("drops a sixth, invented type and returns the state unchanged", () => {
    const before = atGate();
    const after = reduce(before, { type: "incident-cancelled", data: { incidentId: INC } });
    expect(after).toBe(before);
  });

  const junk: unknown[] = [
    null,
    undefined,
    "",
    "not json at all",
    "{",
    "[]",
    42,
    [],
    {},
    { data: {} },
    { type: "incident-opened" }, // no data object
    { type: "incident-opened", data: "nope" }, // data not an object
    { type: 7, data: {} },
    JSON.stringify({ incidentId: INC }) // a bare payload, no envelope
  ];

  for (const [i, raw] of junk.entries()) {
    it(`survives malformed frame #${i}`, () => {
      const before = atGate();
      let after: unknown;
      expect(() => {
        after = reduce(before, raw);
      }).not.toThrow();
      expect(after).toBe(before);
    });
  }

  it("parses a JSON string frame as readily as an object", () => {
    expect(parseFrame(JSON.stringify(opened()))).toEqual(opened());
    expect(parseFrame("nope")).toBeNull();
    expect(parseFrame({ type: "x" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// reduce(): per-type behaviour
// ---------------------------------------------------------------------------

describe("incident-opened", () => {
  it("records the incident, its severity and its status", () => {
    const s = reduce(initialState(), opened());
    expect(s.incidentId).toBe(INC);
    expect(s.incident.title).toBe("checkout-api p99 at 4s");
    expect(s.incident.severity).toBe("sev1");
    expect(s.incident.status).toBe("triaging");
  });

  it("refuses a severity or status outside the bound set rather than rendering it", () => {
    const s = reduce(initialState(), opened({ severity: "sev9", status: "on_fire" }));
    expect(s.incident.severity).toBeNull();
    expect(s.incident.status).toBe("new");
  });

  it("needs an incident id", () => {
    const before = initialState();
    expect(reduce(before, opened({ incidentId: "" }))).toBe(before);
  });

  it("resets the steps and timeline when a different incident takes over", () => {
    let s = reduce(initialState(), opened());
    s = reduce(s, event());
    s = reduce(s, progress("collect-signals", "complete"));
    expect(s.timeline).toHaveLength(1);

    s = reduce(s, {
      type: "incident-opened",
      data: { ...opened().data, incidentId: OTHER, title: "other" }
    });
    expect(s.incidentId).toBe(OTHER);
    expect(s.timeline).toEqual([]);
    expect(s.steps["collect-signals"].status).toBe("pending");
  });
});

describe("timeline-event", () => {
  it("appends the event", () => {
    const s = reduce(reduce(initialState(), opened()), event());
    expect(s.timeline).toHaveLength(1);
    expect(s.timeline[0].kind).toBe("hypothesis");
    expect(s.timeline[0].body).toContain("14:02 deploy");
  });

  it("dedupes a replayed event by id instead of doubling the timeline", () => {
    let s = reduce(initialState(), opened());
    s = reduce(s, event());
    s = reduce(s, event({ event: { body: "corrected body" } }));
    expect(s.timeline).toHaveLength(1);
    expect(s.timeline[0].body).toBe("corrected body");

    s = reduce(s, event({ event: { id: 2, body: "second" } }));
    expect(s.timeline).toHaveLength(2);
  });

  it("ignores an event for a different incident in the same room", () => {
    const before = reduce(initialState(), opened());
    const after = reduce(before, {
      type: "timeline-event",
      data: { incidentId: OTHER, event: event().data.event }
    });
    expect(after).toBe(before);
  });

  it("falls back for an event kind outside the bound set instead of dropping the text", () => {
    const s = reduce(reduce(initialState(), opened()), event({ event: { kind: "gossip" } }));
    expect(UI_TIMELINE_EVENT_KINDS).toContain(s.timeline[0].kind);
  });
});

describe("workflow-progress", () => {
  it("lights up one of the six steps and records the workflow id", () => {
    const s = reduce(reduce(initialState(), opened()), progress("recall-similar", "running", "3 candidates"));
    expect(s.steps["recall-similar"]).toEqual({ status: "running", detail: "3 candidates" });
    expect(s.workflowId).toBe("wf_abc123");
    // No other step moved.
    expect(s.steps["collect-signals"].status).toBe("pending");
  });

  it("sees both edges of a step", () => {
    let s = reduce(initialState(), opened());
    s = reduce(s, progress("collect-signals", "running"));
    expect(s.steps["collect-signals"].status).toBe("running");
    s = reduce(s, progress("collect-signals", "complete"));
    expect(s.steps["collect-signals"].status).toBe("complete");
  });

  it("records a failed step without failing the incident", () => {
    const s = reduce(reduce(initialState(), opened()), progress("draft-update", "failed", "UPSTREAM_FAILED"));
    expect(s.steps["draft-update"].status).toBe("failed");
    expect(s.incident.status).toBe("triaging");
  });

  it("ignores a step name or progress status outside the bound sets", () => {
    const before = reduce(initialState(), opened());
    expect(reduce(before, progress("page-the-cto", "running"))).toBe(before);
    expect(reduce(before, progress("publish", "sort-of-running"))).toBe(before);
  });
});

describe("status-changed", () => {
  it("moves the incident status", () => {
    const s = reduce(reduce(initialState(), opened()), statusChanged("published"));
    expect(s.incident.status).toBe("published");
  });

  it("ignores a status outside the bound set", () => {
    const before = reduce(initialState(), opened());
    expect(reduce(before, statusChanged("mostly_fine"))).toBe(before);
  });
});

describe("error", () => {
  it("keeps the bound error shape, code and all", () => {
    const s = reduce(initialState(), errorFrame());
    expect(s.error).toEqual({ code: "UPSTREAM_FAILED", message: "The model call timed out." });
    const html = renderError(s);
    expect(html).toContain("UPSTREAM_FAILED");
    expect(html).toContain("The model call timed out.");
  });

  it("renders nothing when there is nothing wrong", () => {
    expect(renderError(initialState())).toBe("");
  });
});

// ---------------------------------------------------------------------------
// The six-step list
// ---------------------------------------------------------------------------

describe("the six-step progress list", () => {
  it("starts with all six steps present and pending", () => {
    const s = initialState();
    expect(Object.keys(s.steps).sort()).toEqual([...UI_WORKFLOW_STEPS].sort());
    for (const step of UI_WORKFLOW_STEPS) {
      // Every step must be present, not merely not-running.
      expect(s.steps[step], `missing step ${step}`).toBeDefined();
      expect(s.steps[step]?.status).toBe("pending");
    }
  });

  it("renders all six, in bound order, before any progress frame arrives", () => {
    expect(stepsIn(renderWorkflowSteps(initialState()))).toEqual([...UI_WORKFLOW_STEPS]);
  });

  it("still renders all six once progress arrives", () => {
    const s = reduce(reduce(initialState(), opened()), progress("publish", "complete"));
    const html = renderWorkflowSteps(s);
    expect(stepsIn(html)).toEqual([...UI_WORKFLOW_STEPS]);
    expect(html).toContain('data-step="publish" data-progress="complete"');
  });

  it("marks the step waiting on the human, and only that step", () => {
    const html = renderWorkflowSteps(atGate());
    expect([...html.matchAll(/data-awaiting="true"/g)]).toHaveLength(1);
    const gateRow = html.split("<li").find((row) => row.includes('data-step="await-approval"'));
    expect(gateRow).toContain('data-awaiting="true"');
    expect(gateRow).toContain("needs you");
  });

  it("marks nothing as awaiting before the gate is reached", () => {
    const s = reduce(reduce(initialState(), opened()), progress("collect-signals", "running"));
    expect(renderWorkflowSteps(s)).not.toContain('data-awaiting="true"');
  });
});

// ---------------------------------------------------------------------------
// The approval gate
// ---------------------------------------------------------------------------

describe("the approval gate", () => {
  it("is shut with nothing open", () => {
    expect(isAwaitingApproval(initialState())).toBe(false);
  });

  it("is shut while the agent is still working", () => {
    const s = reduce(reduce(initialState(), opened()), progress("draft-update", "running"));
    expect(isAwaitingApproval(s)).toBe(false);
  });

  it("opens on the awaiting_approval status", () => {
    const s = reduce(reduce(initialState(), opened()), statusChanged("awaiting_approval"));
    expect(isAwaitingApproval(s)).toBe(true);
  });

  it("opens on the await-approval step reporting running", () => {
    const s = reduce(reduce(initialState(), opened()), progress("await-approval", "running"));
    expect(isAwaitingApproval(s)).toBe(true);
  });

  for (const terminal of ["published", "rejected", "failed"]) {
    it(`is shut again once the incident is ${terminal}`, () => {
      const s = reduce(atGate(), statusChanged(terminal));
      expect(isAwaitingApproval(s)).toBe(false);
    });
  }

  it("refuses a decision when nothing is awaiting approval", () => {
    const s = reduce(reduce(initialState(), opened()), progress("collect-signals", "running"));
    expect(decisionMessage(s, true, "")).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(decisionMessage(s, false, "looks wrong")).toMatchObject({ ok: false, code: "CONFLICT" });
  });

  it("refuses a rejection with no reason, which is what the API would 400 on", () => {
    const s = atGate();
    for (const reason of [undefined, "", "   ", "\n\t"]) {
      const out = decisionMessage(s, false, reason);
      expect(out).toMatchObject({ ok: false, code: "BAD_REQUEST" });
      expect(out.message).toMatch(/reason/i);
    }
  });

  it("sends a reject frame carrying the trimmed reason", () => {
    const frame = sent(decisionMessage(atGate(), false, "  stale metric, not the deploy  "));
    expect(frame).toEqual({
      type: "reject",
      data: { incidentId: INC, reason: "stale metric, not the deploy" }
    });
  });

  it("sends an approve frame with no reason key when none was typed", () => {
    const frame = sent(decisionMessage(atGate(), true, "   "));
    expect(frame).toEqual({ type: "approve", data: { incidentId: INC } });
    expect("reason" in frame.data).toBe(false);
  });

  it("carries an optional reason on an approval", () => {
    expect(sent(decisionMessage(atGate(), true, "matches INC-882")).data.reason).toBe(
      "matches INC-882"
    );
  });

  it("only ever emits one of the three bound client message types", () => {
    const frames = [
      decisionMessage(atGate(), true, ""),
      decisionMessage(atGate(), false, "no"),
      humanMessage("checkout is slow")
    ];
    for (const f of frames) {
      const frame = sent(f);
      expect(CLIENT_MESSAGE_TYPES).toContain(frame.type);
      // The bound two-key envelope: nothing but type and data.
      expect(Object.keys(frame).sort()).toEqual(["data", "type"]);
      expect(typeof frame.data).toBe("object");
    }
  });

  it("refuses an empty report", () => {
    expect(humanMessage("   ")).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(humanMessage(undefined)).toMatchObject({ ok: false });
  });

  it("says what it is waiting for", () => {
    expect(renderApprovalPrompt(atGate())).toMatch(/approve/i);
    expect(renderApprovalPrompt(reduce(atGate(), statusChanged("published")))).toMatch(/publish/i);
    expect(renderApprovalPrompt(reduce(atGate(), statusChanged("rejected")))).toMatch(/reject/i);
  });
});

// ---------------------------------------------------------------------------
// Rendering: encoding, not just printing
// ---------------------------------------------------------------------------

describe("render helpers", () => {
  it("encodes severity and status as data attributes, not only as text", () => {
    const html = renderIncidentCard(reduce(initialState(), opened()));
    expect(html).toContain('data-severity="sev1"');
    expect(html).toContain('data-status="triaging"');
    expect(html).toContain(INC);
  });

  it("tags each timeline row with its bound event kind", () => {
    const s = reduce(reduce(initialState(), opened()), event());
    expect(renderTimeline(s)).toContain('data-kind="hypothesis"');
  });

  it("escapes a hostile incident title and event body", () => {
    const nasty = '<img src=x onerror="alert(1)">';
    const s = reduce(reduce(initialState(), opened({ title: nasty })), event({ event: { body: nasty } }));
    const html = renderIncidentCard(s) + renderTimeline(s);
    expect(html).not.toContain("<img");
    // The attribute cannot close, so the handler can never be parsed as one.
    expect(html).not.toContain('onerror="');
    expect(html).toContain("&lt;img");
    expect(html).toContain("onerror=&quot;");
  });

  it("escapes every character that could break out of an attribute", () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
    expect(escapeHtml(null)).toBe("");
  });

  it("labels the connection state", () => {
    const s = initialState();
    expect(renderConnection(s)).toBe("connecting");
    expect(renderConnection(setConnection(s, "open"))).toBe("live");
    expect(renderConnection(setConnection(s, "closed"))).toBe("offline");
  });
});

// ---------------------------------------------------------------------------
// The agent WebSocket URL
// ---------------------------------------------------------------------------

describe("the agent WebSocket URL", () => {
  it("uses wss on https and ws on http, on whatever host the page came from", () => {
    expect(agentSocketUrl({ protocol: "https:", host: "triageon.workers.dev" })).toBe(
      "wss://triageon.workers.dev/agents/incident-agent/default"
    );
    expect(agentSocketUrl({ protocol: "http:", host: "localhost:8787" })).toBe(
      "ws://localhost:8787/agents/incident-agent/default"
    );
  });

  it("defaults to the bound room name and honours an explicit one", () => {
    expect(DEFAULT_ROOM).toBe("default");
    expect(agentSocketUrl({ protocol: "https:", host: "h" }, "payments")).toBe(
      "wss://h/agents/incident-agent/payments"
    );
  });

  it("reads the room from the query string, defaulting to default", () => {
    expect(roomFromSearch("")).toBe("default");
    expect(roomFromSearch("?room=payments")).toBe("payments");
    expect(roomFromSearch("?x=1&room=on%20call")).toBe("on call");
    expect(roomFromSearch("?room=")).toBe("default");
  });
});

// ---------------------------------------------------------------------------
// The page, as the Worker actually serves it
// ---------------------------------------------------------------------------

describe("the page the Worker serves", () => {
  it("serves index.html at GET / with the controls and all six step slots", async () => {
    const res = await SELF.fetch("https://example.com/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();

    // The approve control and the reject control, by their bound hook names.
    expect(html).toContain(`id="${IDS.approveButton}"`);
    expect(html).toContain(`id="${IDS.rejectButton}"`);
    // A rejection needs a reason, so the page has somewhere to type one.
    expect(html).toContain(`id="${IDS.rejectReason}"`);

    // A slot for all six workflow steps, in bound order, from the first paint.
    expect(html).toContain(`id="${IDS.workflowSteps}"`);
    expect(stepsIn(html)).toEqual([...UI_WORKFLOW_STEPS]);

    // The rest of the hooks init() looks up must exist, or the page is wired to
    // elements that are not there.
    for (const id of Object.values(IDS)) {
      expect(html, `missing element id ${id}`).toContain(`id="${id}"`);
    }

    // Both controls ship disabled: the gate is shut until an incident is
    // genuinely awaiting approval.
    expect(html).toMatch(/id="approve-button"[^>]*disabled/);
    expect(html).toMatch(/id="reject-button"[^>]*disabled/);

    // The page loads app.js as a module and calls init() - the one DOM entry.
    expect(html).toContain('type="module"');
    expect(html).toContain("init()");
  });

  it("serves the stylesheet it asks for", async () => {
    const res = await SELF.fetch("https://example.com/styles.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
  });

  it("serves app.js so the browser can load the module", async () => {
    const res = await SELF.fetch("https://example.com/app.js");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("export function reduce");
  });
});

// ===========================================================================
// v2: tool calls, correlations and the fleet panel
//
// The two new event kinds arrive in the EXISTING timeline-event frame, so there
// is nothing new to test at the envelope level - ONE_OF_EACH above is still
// exactly five entries and that is the point. What needs testing is that the
// reducer accepts the two new kinds, that the renderer is exhaustive over all
// ten, and that the fleet panel renders the commander's view, renders nothing
// when there is nothing to say, and does not throw on a shape it has not seen.
// ===========================================================================

// ---------------------------------------------------------------------------
// v2 fixtures
// ---------------------------------------------------------------------------

/** A timeline-event frame carrying an arbitrary kind, body and meta. */
const kindEvent = (
  kind: string,
  body: string,
  meta: unknown = null,
  id = 11
): unknown => ({
  type: "timeline-event",
  data: {
    incidentId: INC,
    event: { id, incidentId: INC, kind, body, meta, createdAt: 1_764_000_002_000 }
  }
});

/**
 * The ASSUMED tool_call meta: `ToolResult` from src/shared/types.ts.
 *
 * Nothing in the project emitted a tool_call event when these were written, so
 * this fixture is an assumption and the tests below deliberately also drive the
 * reader with other plausible key names and with no meta at all.
 */
const toolMeta = (over: Record<string, unknown> = {}) => ({
  name: "get_recent_deploys",
  arguments: { service: "checkout-api", since: "2026-12-05T13:30:00Z" },
  result: '{"deploys":[{"sha":"9f3a1c","at":"14:02","service":"checkout-api"}]}',
  ok: true,
  ...over
});

const toolEvent = (over: Record<string, unknown> = {}, body = "Investigating.") =>
  kindEvent("tool_call", body, toolMeta(over));

/** The ASSUMED correlation meta: `CorrelationVerdict`, plus the parent id. */
const correlationMeta = (over: Record<string, unknown> = {}) => ({
  correlated: true,
  parentId: INC,
  relatedIncidentIds: [OTHER],
  note: "Shares redis and timeout with an incident in payments.",
  ...over
});

const correlationEvent = (over: Record<string, unknown> = {}) =>
  kindEvent(
    "correlation",
    "Tied to inc_m4k2p2_0000 in payments: both mention redis and timeout.",
    correlationMeta(over),
    12
  );

/**
 * A GET /api/fleet body in the ASSUMED shape.
 *
 * Written before src/fleet/ existed, off FleetReport and CorrelationVerdict in
 * src/shared/types.ts. It is kept now that the real shape is known (see
 * VERIFIED_FLEET_VIEW below) because it is a second shape the reader has to
 * cope with, and coping with both is the actual requirement.
 */
const FLEET_BODY = {
  incidents: [
    {
      incidentId: INC,
      room: "default",
      title: "checkout-api p99 at 4s",
      severity: "sev1",
      status: "triaging",
      keywords: "checkout latency deploy timeout",
      openedAt: 1_764_000_000_000
    },
    {
      incidentId: OTHER,
      room: "payments",
      title: "card authorisation timeouts",
      severity: "sev2",
      status: "triaging",
      keywords: "card auth redis timeout",
      openedAt: 1_764_000_000_500
    }
  ],
  correlations: [
    {
      correlated: true,
      parentId: INC,
      relatedIncidentIds: [OTHER],
      note: "Opened 500ms apart sharing timeout; the first is the parent."
    }
  ]
};

/** A state with an incident open and a fleet view folded in. */
const withFleet = (payload: unknown = FLEET_BODY) =>
  setFleet(reduce(initialState(), opened()), payload);

// ---------------------------------------------------------------------------
// The closed set grew to ten
// ---------------------------------------------------------------------------

describe("the ten bound timeline event kinds", () => {
  it("carries exactly ten, including the two new ones", () => {
    expect(UI_TIMELINE_EVENT_KINDS).toHaveLength(10);
    expect(TIMELINE_EVENT_KINDS).toHaveLength(10);
    expect(UI_TIMELINE_EVENT_KINDS).toContain("tool_call");
    expect(UI_TIMELINE_EVENT_KINDS).toContain("correlation");
  });

  it("has a human label for every one of them, with none left over", () => {
    expect(Object.keys(KIND_LABELS).sort()).toEqual([...UI_TIMELINE_EVENT_KINDS].sort());
    // KIND_LABELS is imported from untyped app.js; read it through a string
    // index view so the loop variable's type does not have to be narrowed.
    const labels = KIND_LABELS as Record<string, string | undefined>;
    for (const kind of UI_TIMELINE_EVENT_KINDS) {
      expect(typeof labels[kind], `no label for ${kind}`).toBe("string");
      expect(labels[kind]).not.toBe("");
    }
  });

  it("added no server-to-client frame type to carry them", () => {
    // The whole reason these are timeline events and not frames of their own.
    expect(SERVER_MESSAGE_TYPES).toHaveLength(5);
    expect(SERVER_MESSAGE_TYPES).not.toContain("tool-call");
    expect(SERVER_MESSAGE_TYPES).not.toContain("correlation");
  });
});

describe("the reducer accepts both new kinds in the existing frame", () => {
  for (const kind of ["tool_call", "correlation"]) {
    it(`keeps a ${kind} event as itself rather than rewriting the kind`, () => {
      const s = reduce(reduce(initialState(), opened()), kindEvent(kind, "body", null));
      expect(s.timeline).toHaveLength(1);
      expect(s.timeline[0].kind).toBe(kind);
    });
  }

  it("keeps the meta object a tool call needs", () => {
    const s = reduce(reduce(initialState(), opened()), toolEvent());
    expect(s.timeline[0].meta.name).toBe("get_recent_deploys");
    expect(s.timeline[0].meta.ok).toBe(true);
  });

  it("still normalises an eleventh, invented kind instead of throwing", () => {
    const s = reduce(reduce(initialState(), opened()), kindEvent("tool_thought", "hm"));
    expect(UI_TIMELINE_EVENT_KINDS).toContain(s.timeline[0].kind);
    expect(s.timeline[0].body).toBe("hm");
  });
});

// ---------------------------------------------------------------------------
// The renderer is exhaustive over ten
// ---------------------------------------------------------------------------

describe("renderTimelineEvent is exhaustive over all ten kinds", () => {
  for (const kind of UI_TIMELINE_EVENT_KINDS) {
    it(`renders a ${kind} row tagged with its kind`, () => {
      const html = renderTimelineEvent({
        id: 1,
        kind,
        body: "something happened",
        meta: null,
        createdAt: 1_764_000_000_000
      });
      expect(typeof html).toBe("string");
      expect(html).toContain(`data-kind="${kind}"`);
      expect(html).toContain("event-time");
    });
  }

  const hostile: unknown[] = [
    { kind: "gossip", body: "x", meta: null, createdAt: 1 },
    { kind: "tool_call", body: "x", meta: "not an object", createdAt: 1 },
    { kind: "correlation", body: "x", meta: [], createdAt: 1 },
    { kind: null, body: null, meta: null, createdAt: null },
    {},
    null,
    undefined
  ];

  for (const [i, event] of hostile.entries()) {
    it(`survives hostile event #${i} without throwing`, () => {
      let html: unknown;
      expect(() => {
        html = renderTimelineEvent(event);
      }).not.toThrow();
      expect(typeof html).toBe("string");
      expect(html as string).toContain("<li class=\"event\"");
    });
  }

  it("renders a full timeline of every kind at once", () => {
    let s = reduce(initialState(), opened());
    for (const [i, kind] of UI_TIMELINE_EVENT_KINDS.entries()) {
      s = reduce(s, kindEvent(kind, `event ${i}`, null, 100 + i));
    }
    const html = renderTimeline(s);
    for (const kind of UI_TIMELINE_EVENT_KINDS) {
      expect(html, `missing ${kind}`).toContain(`data-kind="${kind}"`);
    }
  });
});

// ---------------------------------------------------------------------------
// tool_call: what the model decided to call, and what came back
// ---------------------------------------------------------------------------

describe("the five bound tool names", () => {
  it("is the closed set, with a label for each", () => {
    expect([...TOOL_NAMES].sort()).toEqual([
      "escalate_severity",
      "get_error_rate",
      "get_queue_health",
      "get_recent_deploys",
      "search_past_incidents"
    ]);
    expect(Object.keys(TOOL_LABELS).sort()).toEqual([...TOOL_NAMES].sort());
  });
});

describe("a tool_call row shows the decision the model made", () => {
  it("names the tool, in the raw form a reviewer can grep for", () => {
    const html = renderToolCall({ kind: "tool_call", body: "", meta: toolMeta() });
    expect(html).toContain("get_recent_deploys");
    expect(html).toContain('class="tool-name"');
  });

  it("shows the arguments it chose, as key/value pairs", () => {
    const html = renderToolCall({ kind: "tool_call", body: "", meta: toolMeta() })!;
    expect(html).toContain("service");
    expect(html).toContain("checkout-api");
    expect(html).toContain('class="tool-arg-key"');
  });

  it("shows whether it worked, encoded and not only printed", () => {
    const ok = renderToolCall({ kind: "tool_call", body: "", meta: toolMeta() })!;
    expect(ok).toContain('data-ok="true"');
    expect(ok).toContain("ok");

    const bad = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: toolMeta({ ok: false, result: '{"error":"no such service"}' })
    })!;
    expect(bad).toContain('data-ok="false"');
    expect(bad).toContain("failed");
  });

  it("says only that it ran when the payload does not say whether it worked", () => {
    const html = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: { name: "get_error_rate", arguments: {} }
    })!;
    expect(html).toContain('data-ok="unknown"');
    expect(html).toContain("ran");
  });

  it("shows what came back", () => {
    const html = renderToolCall({ kind: "tool_call", body: "", meta: toolMeta() })!;
    expect(html).toContain("9f3a1c");
  });

  it("folds a long result away so several calls stay compact", () => {
    const html = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: toolMeta({ result: `{"deploys":[${'{"sha":"9f3a1c"},'.repeat(40)}]}` })
    })!;
    expect(html).toContain("<details");
    expect(html).toContain("<summary");
    expect(html).toContain("9f3a1c");
    // One line closed, the whole thing open: the row cannot set its own height
    // from the size of a tool result.
    expect(html).toContain("tool-result-body");
  });

  it("does not repeat the prose body above a row that already says it", () => {
    const s = reduce(reduce(initialState(), opened()), toolEvent());
    const html = renderTimeline(s);
    expect(html).toContain('class="tool-call"');
    // The compact row replaces the paragraph; this is what stops five calls
    // per incident from drowning the hypothesis and the draft.
    expect(html).not.toContain('class="event-body"');
  });

  it("keeps the body when the meta could not be read, rather than showing nothing", () => {
    const s = reduce(
      reduce(initialState(), opened()),
      kindEvent("tool_call", "the model asked for something this console cannot read", null)
    );
    const html = renderTimeline(s);
    expect(html).toContain('class="event-body"');
    expect(html).toContain("cannot read");
  });

  it("names the tool in the row header, using the human label", () => {
    const label = eventKindLabel({ kind: "tool_call", body: "", meta: toolMeta() });
    expect(label).toContain("Tool");
    expect(label).toContain("Recent deploys");
  });

  it("caps how many arguments go on the line and counts the rest", () => {
    const html = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: toolMeta({ arguments: { a: 1, b: 2, c: 3, d: 4, e: 5 } })
    })!;
    expect(html).toContain("+2");
  });

  it("truncates a long argument instead of letting it set the row height", () => {
    const html = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: toolMeta({ arguments: { query: "x".repeat(400) } })
    })!;
    expect(html).toContain("…");
    expect(html).not.toContain("x".repeat(200));
  });
});

describe("a tool name outside the bound five still renders", () => {
  it("renders it, marked, rather than crashing or dropping it", () => {
    const html = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: { name: "page_the_cto", arguments: { who: "everyone" }, ok: false }
    })!;
    expect(html).toContain("page_the_cto");
    expect(html).toContain('data-unknown-tool="true"');
  });

  it("gives it a readable label without inventing a bound one", () => {
    expect(TOOL_NAMES).not.toContain("page_the_cto");
    const label = eventKindLabel({ kind: "tool_call", body: "", meta: { name: "page_the_cto" } });
    expect(label).toContain("page the cto");
  });

  it("cannot be fooled into reading a label off the prototype chain", () => {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const html = renderToolCall({ kind: "tool_call", body: "", meta: { name, ok: true } });
      expect(typeof html).toBe("string");
      expect(html as string).toContain('class="tool-name"');
      // A label read off the prototype would put "function" in the markup.
      expect(html as string).not.toContain("function");
    }
  });
});

describe("normaliseToolCall reads a shape it was not promised", () => {
  it("reads the assumed ToolResult shape", () => {
    const call = normaliseToolCall({ kind: "tool_call", body: "", meta: toolMeta() })!;
    expect(call.name).toBe("get_recent_deploys");
    expect(call.known).toBe(true);
    expect(call.ok).toBe(true);
    expect(call.args.map((a: { key: string }) => a.key)).toContain("service");
  });

  const aliases: Array<[string, Record<string, unknown>]> = [
    ["tool/args/output", { tool: "get_error_rate", args: { window: "15m" }, output: "4.2%" }],
    ["toolName/input/response", { toolName: "get_queue_health", input: { q: "jobs" }, response: "ok" }],
    ["tool_name/parameters/value", { tool_name: "get_error_rate", parameters: {}, value: "1%" }],
    ["success instead of ok", { name: "get_error_rate", success: false, result: "boom" }],
    ["status instead of ok", { name: "get_error_rate", status: "error", result: "boom" }],
    ["an error field instead of ok", { name: "get_error_rate", error: "no such window" }]
  ];

  for (const [label, meta] of aliases) {
    it(`reads ${label}`, () => {
      const call = normaliseToolCall({ kind: "tool_call", body: "", meta })!;
      expect(call).not.toBeNull();
      expect(typeof call.name).toBe("string");
      expect(renderToolCall({ kind: "tool_call", body: "", meta })).toContain("tool-name");
    });
  }

  it("reads false out of success, status and error alike", () => {
    for (const meta of [
      { name: "get_error_rate", success: false },
      { name: "get_error_rate", status: "failed" },
      { name: "get_error_rate", error: "nope" }
    ]) {
      expect(normaliseToolCall({ kind: "tool_call", body: "", meta })!.ok).toBe(false);
    }
  });

  it("finds a bound tool name in the body when there is no meta at all", () => {
    const call = normaliseToolCall({
      kind: "tool_call",
      body: "Decided to call search_past_incidents next.",
      meta: null
    })!;
    expect(call.name).toBe("search_past_incidents");
    expect(call.known).toBe(true);
  });

  it("gives up and returns null rather than guessing", () => {
    expect(normaliseToolCall({ kind: "tool_call", body: "no tool here", meta: null })).toBeNull();
    expect(normaliseToolCall({ kind: "tool_call", body: "", meta: {} })).toBeNull();
    expect(normaliseToolCall(null)).toBeNull();
    expect(normaliseToolCall(undefined)).toBeNull();
  });

  it("never throws, whatever the meta is", () => {
    const cyclic: Record<string, unknown> = { name: "get_error_rate", arguments: {} };
    (cyclic.arguments as Record<string, unknown>).self = cyclic.arguments;
    const metas: unknown[] = [
      cyclic,
      { name: 7, arguments: "nope", result: [], ok: "yes" },
      { name: "get_error_rate", arguments: { a: { deeply: { nested: [1, 2, 3] } } } },
      { name: "get_error_rate", result: { not: "a string" } },
      [],
      "a string",
      42
    ];
    for (const [i, meta] of metas.entries()) {
      expect(() => {
        renderToolCall({ kind: "tool_call", body: "", meta });
        normaliseToolCall({ kind: "tool_call", body: "", meta });
      }, `meta #${i}`).not.toThrow();
    }
  });

  it("escapes a hostile tool name, argument and result", () => {
    const nasty = '<img src=x onerror="alert(1)">';
    const html = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: { name: nasty, arguments: { [nasty]: nasty }, result: nasty, ok: true }
    })!;
    expect(html).not.toContain("<img");
    expect(html).not.toContain('onerror="');
    expect(html).toContain("&lt;img");
  });
});

// ---------------------------------------------------------------------------
// correlation: this incident is part of something bigger
// ---------------------------------------------------------------------------

describe("a correlation row", () => {
  it("keeps the commander's sentence as the body, unrewritten", () => {
    const s = reduce(reduce(initialState(), opened()), correlationEvent());
    const html = renderTimeline(s);
    expect(html).toContain('data-kind="correlation"');
    expect(html).toContain("both mention redis and timeout");
  });

  it("encodes the bound outcome as a data attribute", () => {
    for (const outcome of FLEET_OUTCOMES) {
      const html = renderTimelineEvent({
        kind: "correlation",
        body: "x",
        meta: { outcome },
        createdAt: 1
      });
      expect(html).toContain(`data-outcome="${outcome}"`);
    }
  });

  it("knows the three bound outcomes and refuses a fourth", () => {
    expect([...FLEET_OUTCOMES].sort()).toEqual(["correlated", "independent", "unavailable"]);
    expect(normaliseCorrelation({ kind: "correlation", meta: { outcome: "vibes" } }).outcome).toBeNull();
  });

  it("reads correlated:true/false into the outcome when no outcome is given", () => {
    expect(normaliseCorrelation({ kind: "correlation", meta: { correlated: true } }).outcome).toBe(
      "correlated"
    );
    expect(normaliseCorrelation({ kind: "correlation", meta: { correlated: false } }).outcome).toBe(
      "independent"
    );
  });

  it("shows which incidents were tied together", () => {
    const html = renderTimelineEvent({
      kind: "correlation",
      body: "tied",
      meta: correlationMeta(),
      createdAt: 1
    });
    expect(html).toContain(INC);
    expect(html).toContain(OTHER);
    expect(html).toContain('class="fleet-link"');
  });

  it("does not list the parent twice as its own relation", () => {
    const link = normaliseCorrelation({
      kind: "correlation",
      meta: { parentId: INC, relatedIncidentIds: [INC, OTHER] }
    });
    expect(link.parentId).toBe(INC);
    expect(link.related).toEqual([OTHER]);
  });

  it("reads snake_case and a lone string as readily as the assumed shape", () => {
    const link = normaliseCorrelation({
      kind: "correlation",
      meta: { parent_id: INC, related_incident_ids: OTHER }
    });
    expect(link.parentId).toBe(INC);
    expect(link.related).toEqual([OTHER]);
  });

  it("never throws, whatever the meta is", () => {
    for (const meta of [null, undefined, [], "x", 1, { relatedIncidentIds: [1, null, {}] }]) {
      expect(() => normaliseCorrelation({ kind: "correlation", body: "x", meta })).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// The fleet panel
// ---------------------------------------------------------------------------

describe("GET /api/fleet, as this console asks for it", () => {
  it("polls the bound route on a sensible interval", () => {
    expect(FLEET_URL).toBe("/api/fleet");
    expect(FLEET_POLL_MS).toBeGreaterThanOrEqual(5_000);
    expect(FLEET_POLL_MS).toBeLessThanOrEqual(60_000);
  });
});

describe("the fleet panel renders the commander's view", () => {
  it("reads the assumed shape: open incidents and correlations", () => {
    const fleet = normaliseFleet(FLEET_BODY);
    expect(fleet.ok).toBe(true);
    expect(fleet.incidents).toHaveLength(2);
    expect(fleet.correlations).toHaveLength(1);
    expect(fleet.incidents[1]!.room).toBe("payments");
    expect(fleet.correlations[0]!.incidentIds).toEqual([INC, OTHER]);
  });

  it("validates severity and status against the bound sets", () => {
    const fleet = normaliseFleet({
      incidents: [{ incidentId: "a", room: "r", title: "t", severity: "sev9", status: "on_fire" }]
    });
    expect(fleet.incidents[0]!.severity).toBeNull();
    expect(fleet.incidents[0]!.status).toBeNull();
  });

  it("says, in one sentence, that this incident is part of something bigger", () => {
    const html = renderFleetPanel(withFleet());
    expect(html).toMatch(/part of something bigger/i);
    expect(fleetPanelHidden(withFleet())).toBe(false);
  });

  it("lists the other room's open incident and not this room's own", () => {
    const model = fleetModel(withFleet());
    expect(model.elsewhere).toHaveLength(1);
    expect(model.elsewhere[0].incidentId).toBe(OTHER);
    expect(model.rooms).toEqual(["payments"]);
    expect(renderFleetPanel(withFleet())).toContain("payments");
  });

  it("leaves a terminal incident out of the open set", () => {
    const model = fleetModel(
      withFleet({
        incidents: [{ incidentId: OTHER, room: "payments", title: "done", status: "published" }]
      })
    );
    expect(model.elsewhere).toEqual([]);
  });

  it("marks this incident as correlated only when it is actually in the group", () => {
    expect(fleetModel(withFleet()).correlated).toBe(true);
    const notMine = withFleet({
      ...FLEET_BODY,
      correlations: [{ correlated: true, parentId: "inc_zzz", relatedIncidentIds: ["inc_yyy"] }]
    });
    expect(fleetModel(notMine).correlated).toBe(false);
    expect(fleetModel(notMine).others).toHaveLength(1);
  });

  it("drops a verdict of independent rather than showing a non-event", () => {
    const fleet = normaliseFleet({
      correlations: [{ correlated: false, parentId: INC, relatedIncidentIds: [OTHER] }]
    });
    expect(fleet.correlations).toEqual([]);
  });

  it("surfaces a correlation that arrived over the socket, with no poll at all", () => {
    // The live route: the existing timeline-event frame, no fleet poll.
    const s = reduce(reduce(initialState(), opened()), correlationEvent());
    expect(s.fleet).toBeNull();
    const model = fleetModel(s);
    expect(model.live).toHaveLength(1);
    expect(model.correlated).toBe(true);
    expect(fleetPanelHidden(s)).toBe(false);
    expect(renderFleetPanel(s)).toMatch(/part of something bigger/i);
  });

  it("escapes a hostile room name and note", () => {
    const nasty = '<img src=x onerror="alert(1)">';
    const html = renderFleetPanel(
      withFleet({
        incidents: [{ incidentId: OTHER, room: nasty, title: nasty, status: "triaging" }],
        correlations: [{ correlated: true, parentId: INC, relatedIncidentIds: [nasty], note: nasty }]
      })
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain('onerror="');
    expect(html).toContain("&lt;img");
  });
});

describe("the fleet panel stays out of the way when there is nothing to show", () => {
  it("renders nothing at all before any poll has succeeded", () => {
    expect(renderFleetPanel(initialState())).toBe("");
    expect(fleetPanelHidden(initialState())).toBe(true);
  });

  it("renders nothing when this is the only room with an incident", () => {
    const only = withFleet({
      incidents: [FLEET_BODY.incidents[0]],
      correlations: []
    });
    expect(renderFleetPanel(only)).toBe("");
    expect(fleetPanelHidden(only)).toBe(true);
  });

  it("renders nothing on an empty fleet view", () => {
    for (const payload of [{ incidents: [], correlations: [] }, { incidents: [] }, []]) {
      const s = withFleet(payload);
      expect(normaliseFleet(payload).ok).toBe(true);
      expect(renderFleetPanel(s), JSON.stringify(payload)).toBe("");
      expect(fleetPanelHidden(s)).toBe(true);
    }
  });

  it("does not shout an unreadable fleet view at an operator mid-incident", () => {
    // ok:false is a developer's problem; it goes to the console, not the screen.
    const s = withFleet({ totally: "unexpected" });
    expect(s.fleet.ok).toBe(false);
    expect(s.fleet.error).toBeTruthy();
    expect(renderFleetPanel(s)).toBe("");
    expect(fleetPanelHidden(s)).toBe(true);
  });
});

describe("normaliseFleet tolerates a shape it was never promised", () => {
  const alternatives: Array<[string, unknown]> = [
    ["reports/links", { reports: FLEET_BODY.incidents, links: FLEET_BODY.correlations }],
    ["open/groups", { open: FLEET_BODY.incidents, groups: FLEET_BODY.correlations }],
    ["openIncidents", { openIncidents: FLEET_BODY.incidents }],
    ["open_incidents", { open_incidents: FLEET_BODY.incidents }],
    ["a bare array of incidents", FLEET_BODY.incidents],
    ["snake_case fields", {
      incidents: [
        {
          incident_id: OTHER,
          room: "payments",
          title: "card auth timeouts",
          severity: "sev2",
          status: "triaging",
          opened_at: 1_764_000_000_500
        }
      ]
    }],
    ["a lone verdict rather than a list", {
      incidents: [],
      correlation: { correlated: true, parentId: INC, relatedIncidentIds: [OTHER] }
    }]
  ];

  for (const [label, payload] of alternatives) {
    it(`reads ${label}`, () => {
      const fleet = normaliseFleet(payload);
      expect(fleet.ok, label).toBe(true);
      expect(Array.isArray(fleet.incidents)).toBe(true);
      expect(Array.isArray(fleet.correlations)).toBe(true);
      expect(fleet.incidents.length + fleet.correlations.length).toBeGreaterThan(0);
    });
  }

  const malformed: unknown[] = [
    null,
    undefined,
    "",
    "not json at all",
    0,
    42,
    true,
    {},
    { incidents: "nope" },
    { incidents: {} },
    { correlations: "nope" },
    { totally: "unexpected" },
    { error: { code: "UPSTREAM_FAILED", message: "the commander is unreachable" } },
    [[]],
    [null, 3, "x"],
    { incidents: [null, 3, "x", {}, []] },
    { incidents: [{ incidentId: 7 }] },
    { correlations: [null, {}, { parentId: 7 }] },
    { incidents: [{ incidentId: "a", room: "r", title: "t", openedAt: "not a number" }] }
  ];

  for (const [i, payload] of malformed.entries()) {
    it(`never throws on malformed payload #${i}`, () => {
      let fleet: ReturnType<typeof normaliseFleet>;
      expect(() => {
        fleet = normaliseFleet(payload);
      }, JSON.stringify(payload) ?? String(payload)).not.toThrow();
      expect(Array.isArray(fleet!.incidents)).toBe(true);
      expect(Array.isArray(fleet!.correlations)).toBe(true);
      expect(typeof fleet!.ok).toBe("boolean");

      // And it must still render, and render to nothing rather than to junk.
      const s = setFleet(reduce(initialState(), opened()), payload);
      let html: unknown;
      expect(() => {
        html = renderFleetPanel(s);
      }).not.toThrow();
      expect(typeof html).toBe("string");
    });
  }

  it("reports the bound error body as unreadable rather than rendering it", () => {
    const fleet = normaliseFleet({
      error: { code: "UPSTREAM_FAILED", message: "the commander is unreachable" }
    });
    expect(fleet.ok).toBe(false);
    expect(fleet.error).toContain("UPSTREAM_FAILED");
    expect(fleet.incidents).toEqual([]);
  });

  it("drops an incident with nothing to identify it by", () => {
    expect(normaliseFleet({ incidents: [{ room: "payments" }] }).incidents).toEqual([]);
  });

  it("drops a correlation that names no incident", () => {
    expect(normaliseFleet({ correlations: [{ correlated: true, note: "something" }] }).correlations)
      .toEqual([]);
  });
});

describe("setFleet is a pure transition like setConnection", () => {
  it("does not mutate the state it was given", () => {
    const before = reduce(initialState(), opened());
    const snapshot = JSON.stringify(before);
    setFleet(before, FLEET_BODY);
    setFleet(before, { junk: true });
    setFleet(before, null);
    expect(JSON.stringify(before)).toBe(snapshot);
  });

  it("leaves the rest of the state alone", () => {
    const before = atGate();
    const after = setFleet(before, FLEET_BODY);
    expect(after.incidentId).toBe(before.incidentId);
    expect(after.timeline).toBe(before.timeline);
    expect(isAwaitingApproval(after)).toBe(true);
  });

  it("starts out with no fleet view, which is what keeps the panel hidden", () => {
    expect(initialState().fleet).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Small helpers the rows depend on
// ---------------------------------------------------------------------------

describe("truncate and collapseWhitespace", () => {
  it("shortens with an ellipsis only when it has to", () => {
    expect(truncate("short", 20)).toBe("short");
    expect(truncate("x".repeat(30), 10)).toHaveLength(10);
    expect(truncate("x".repeat(30), 10).endsWith("…")).toBe(true);
    expect(truncate(null)).toBe("");
    expect(truncate(undefined)).toBe("");
  });

  it("puts a multi-line result onto one line", () => {
    expect(collapseWhitespace("a\n  b\t\tc  ")).toBe("a b c");
    expect(collapseWhitespace(null)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// The page, with the fleet panel in it
// ---------------------------------------------------------------------------

describe("the page the Worker serves, with the fleet panel", () => {
  it("ships the fleet panel hidden, so an idle console says nothing", async () => {
    const res = await SELF.fetch("https://example.com/");
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).toContain(`id="${IDS.fleetPanel}"`);
    expect(html).toContain(`id="${IDS.fleetBody}"`);
    // The element is in the markup but hidden: renderFleetPanel() is what
    // reveals it, and only when there is something to reveal.
    const panel = html.slice(html.indexOf(`id="${IDS.fleetPanel}"`));
    expect(panel.slice(0, panel.indexOf(">") + 1)).toContain("hidden");

    // The six step slots and both approval controls are still there.
    expect(stepsIn(html)).toEqual([...UI_WORKFLOW_STEPS]);
    expect(html).toContain(`id="${IDS.approveButton}"`);
    expect(html).toContain(`id="${IDS.rejectButton}"`);
  });

  it("styles both new event kinds rather than leaving them unencoded", async () => {
    const res = await SELF.fetch("https://example.com/styles.css");
    expect(res.status).toBe(200);
    const css = await res.text();
    for (const kind of UI_TIMELINE_EVENT_KINDS) {
      expect(css, `no styling for ${kind}`).toContain(`data-kind="${kind}"`);
    }
    // No framework, no CDN, no external font - still true.
    expect(css).not.toContain("http://");
    expect(css).not.toContain("https://");
    expect(css).not.toContain("@import");
    // And reduced motion is still respected.
    expect(css).toContain("prefers-reduced-motion");
  });
});

// ---------------------------------------------------------------------------
// GET /api/fleet, as src/fleet actually answers it
//
// Written against the ASSUMED shape above, then checked against the real one
// once src/fleet/ landed. The real `FleetView` (src/fleet/store.ts) differs in
// two ways that mattered and are now covered here: the incident list is called
// `openIncidents`, and a correlation is a parent/child PAIR carrying
// `childId` and `sharedKeywords` rather than a verdict carrying
// `relatedIncidentIds` and a note.
// ---------------------------------------------------------------------------

/**
 * VERIFIED against FleetView / FleetIncidentSummary / FleetCorrelationLink in
 * src/fleet/store.ts, which src/index.ts returns unwrapped from
 * `GET /api/fleet` via `commander.getFleetView()`.
 */
const VERIFIED_FLEET_VIEW = {
  generatedAt: 1_764_000_003_000,
  rooms: [
    { room: "default", openIncidents: 1 },
    { room: "payments", openIncidents: 1 }
  ],
  openIncidents: [
    {
      incidentId: INC,
      room: "default",
      title: "checkout-api p99 at 4s",
      severity: "sev1",
      status: "triaging",
      keywords: "checkout redis timeout deploy",
      openedAt: 1_764_000_000_000
    },
    {
      incidentId: OTHER,
      room: "payments",
      title: "card authorisation timeouts",
      severity: "sev2",
      status: "triaging",
      keywords: "card redis timeout",
      openedAt: 1_764_000_000_500
    }
  ],
  correlations: [
    {
      parentId: INC,
      childId: OTHER,
      sharedKeywords: ["redis", "timeout"],
      drawnAt: 1_764_000_001_000
    }
  ]
};

describe("the real FleetView from src/fleet/store.ts", () => {
  it("reads openIncidents as the open set", () => {
    const fleet = normaliseFleet(VERIFIED_FLEET_VIEW);
    expect(fleet.ok).toBe(true);
    expect(fleet.incidents).toHaveLength(2);
    expect(fleet.incidents.map((i: { incidentId: string | null }) => i.incidentId)).toEqual([INC, OTHER]);
    expect(fleet.incidents[1]!.room).toBe("payments");
    expect(fleet.incidents[1]!.severity).toBe("sev2");
    expect(fleet.incidents[1]!.openedAt).toBe(1_764_000_000_500);
  });

  it("reads a correlation stated as a parent/child pair, not as a group", () => {
    // This is the one that caught a real gap: a reader that only knew
    // `relatedIncidentIds` found the parent and lost the child entirely.
    const [link] = normaliseFleet(VERIFIED_FLEET_VIEW).correlations;
    // Destructured out of an array, so the type is optional; the assertion
    // below is the point of the test and would fail loudly if it were absent.
    if (!link) throw new Error("expected one correlation");
    expect(link.parentId).toBe(INC);
    expect(link.related).toEqual([OTHER]);
    expect(link.incidentIds).toEqual([INC, OTHER]);
  });

  it("reads the shared keywords the tie was drawn on", () => {
    const [link] = normaliseFleet(VERIFIED_FLEET_VIEW).correlations;
    if (!link) throw new Error("expected one correlation");
    expect(link.keywords).toEqual(["redis", "timeout"]);
  });

  it("reads keywords given as the bound space-separated string too", () => {
    const link = normaliseCorrelation({
      kind: "correlation",
      meta: { parentId: INC, childId: OTHER, keywords: "redis  timeout deploy" }
    });
    expect(link.keywords).toEqual(["redis", "timeout", "deploy"]);
  });

  it("does not mistake a pair with no verdict field for an independent one", () => {
    // FleetCorrelationLink carries no `correlated` flag - its existence IS the
    // verdict. A reader that required the flag would drop every real tie.
    const [link] = normaliseFleet(VERIFIED_FLEET_VIEW).correlations;
    if (!link) throw new Error("expected one correlation");
    expect(link.outcome).toBeNull();
    expect(normaliseFleet(VERIFIED_FLEET_VIEW).correlations).toHaveLength(1);
  });

  it("shows the whole thing: the sentence, the pair, the evidence, the other room", () => {
    const s = setFleet(reduce(initialState(), opened()), VERIFIED_FLEET_VIEW);
    const html = renderFleetPanel(s);

    expect(fleetPanelHidden(s)).toBe(false);
    expect(html).toMatch(/part of something bigger/i);
    expect(html).toContain(INC);
    expect(html).toContain(OTHER);
    expect(html).toContain("redis");
    expect(html).toContain("timeout");
    // The other room's open incident, and not this room's own.
    expect(html).toContain("payments");
    expect(html).toContain("card authorisation timeouts");
    expect(html).not.toContain("checkout-api p99");
  });

  it("counts rooms from the open set without needing the rooms summary", () => {
    const model = fleetModel(setFleet(reduce(initialState(), opened()), VERIFIED_FLEET_VIEW));
    expect(model.rooms).toEqual(["payments"]);
    expect(model.elsewhere).toHaveLength(1);
  });

  it("goes quiet when the commander has only this room open", () => {
    const s = setFleet(reduce(initialState(), opened()), {
      generatedAt: 1,
      rooms: [{ room: "default", openIncidents: 1 }],
      openIncidents: [VERIFIED_FLEET_VIEW.openIncidents[0]],
      correlations: []
    });
    expect(renderFleetPanel(s)).toBe("");
    expect(fleetPanelHidden(s)).toBe(true);
  });

  it("goes quiet on the empty view the commander answers on a calm day", () => {
    const s = setFleet(reduce(initialState(), opened()), {
      generatedAt: 1,
      rooms: [],
      openIncidents: [],
      correlations: []
    });
    expect(s.fleet.ok).toBe(true);
    expect(renderFleetPanel(s)).toBe("");
    expect(fleetPanelHidden(s)).toBe(true);
  });
});

describe("the tool_call meta this console expects", () => {
  it("is ToolResult, which src/llm/tool-loop.ts is declared to record", () => {
    // VERIFIED to the type, not to an emitted event: nothing writes a tool_call
    // timeline event yet (the lead owns src/agent and src/workflow), so the
    // mapping from `ToolResult` onto `event.meta` is still an assumption. What
    // IS verified is that the loop produces ToolResult - `{name, arguments,
    // result, ok}` - which is the shape read first here.
    const call = normaliseToolCall({
      kind: "tool_call",
      body: "",
      meta: { name: "search_past_incidents", arguments: { query: "redis timeout" }, result: "[]", ok: true }
    })!;
    expect(call.name).toBe("search_past_incidents");
    expect(call.known).toBe(true);
    expect(call.ok).toBe(true);
    expect(call.result).toBe("[]");
  });

  it("renders every one of the five bound tools", () => {
    for (const name of TOOL_NAMES) {
      const html = renderToolCall({
        kind: "tool_call",
        body: "",
        meta: { name, arguments: { a: 1 }, result: "ok", ok: true }
      })!;
      expect(html, name).toContain(name);
      expect(html, name).not.toContain('data-unknown-tool="true"');
      expect(eventKindLabel({ kind: "tool_call", body: "", meta: { name } })).toContain(
        (TOOL_LABELS as Record<string, string>)[name]
      );
    }
  });

  it("keeps a short result on the line and folds a long one away", () => {
    const short = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: { name: "get_error_rate", result: "4.2%", ok: true }
    })!;
    expect(short).toContain("4.2%");
    expect(short).not.toContain("<details");

    const long = renderToolCall({
      kind: "tool_call",
      body: "",
      meta: { name: "get_error_rate", result: "x".repeat(400), ok: true }
    })!;
    expect(long).toContain("<details");
    expect(long).toContain("\u2026");
  });
});
