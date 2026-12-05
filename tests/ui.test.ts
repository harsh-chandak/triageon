/**
 * Acceptance check for the `ui` unit.
 *
 *   [a-ui] app.js imports with no side effects; reduce handles every one of the
 *          five server-to-client types and ignores an unknown type without
 *          throwing; GET / through SELF serves the page and it contains the
 *          approve control, the reject control and a slot for all six workflow
 *          steps.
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
  IDS,
  INCIDENT_STATUSES as UI_INCIDENT_STATUSES,
  SERVER_MESSAGE_TYPES,
  SEVERITIES as UI_SEVERITIES,
  TIMELINE_EVENT_KINDS as UI_TIMELINE_EVENT_KINDS,
  WORKFLOW_STEPS as UI_WORKFLOW_STEPS,
  agentSocketUrl,
  decisionMessage,
  escapeHtml,
  humanMessage,
  initialState,
  isAwaitingApproval,
  parseFrame,
  reduce,
  renderApprovalPrompt,
  renderConnection,
  renderError,
  renderIncidentCard,
  renderTimeline,
  renderWorkflowSteps,
  roomFromSearch,
  setConnection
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
