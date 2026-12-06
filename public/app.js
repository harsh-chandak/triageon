/**
 * triageon front end.
 *
 * PURITY IS A BOUND DECISION (front end module purity): importing this module
 * must have no side effects. Everything exported below is a pure function of
 * its arguments, except `init()`, which is the only place `document` is touched
 * and which index.html calls from an inline module script.
 *
 * There is no build step and no dependencies, so this file CANNOT import from
 * src/. The closed sets below are mirrored BY HAND from src/shared/types.ts and
 * tests/ui.test.ts is what keeps them in step: it asserts the reducer is
 * exhaustive over the five server-to-client message types and that the step
 * list is exactly the six bound step names.
 */

// ---------------------------------------------------------------------------
// Closed sets, mirrored from src/shared/types.ts
// ---------------------------------------------------------------------------

/** WORKFLOW_STEPS, in run order. Durable identity - never reorder or rename. */
export const WORKFLOW_STEPS = [
  "collect-signals",
  "recall-similar",
  "draft-hypothesis",
  "draft-update",
  "await-approval",
  "publish"
];

export const STEP_LABELS = {
  "collect-signals": "Collect signals",
  "recall-similar": "Recall similar incidents",
  "draft-hypothesis": "Draft hypothesis",
  "draft-update": "Draft status update",
  "await-approval": "Await human approval",
  publish: "Publish update"
};

/** PROGRESS_STATUSES plus the "not started yet" state the UI draws itself. */
export const PROGRESS_STATUSES = ["running", "complete", "failed"];

export const SEVERITIES = ["sev1", "sev2", "sev3"];

export const INCIDENT_STATUSES = [
  "new",
  "triaging",
  "awaiting_approval",
  "published",
  "rejected",
  "failed"
];

export const STATUS_LABELS = {
  new: "New",
  triaging: "Triaging",
  awaiting_approval: "Awaiting approval",
  published: "Published",
  rejected: "Rejected",
  failed: "Failed"
};

/** Statuses after which no decision can be taken. */
export const TERMINAL_STATUSES = ["published", "rejected", "failed"];

/**
 * TIMELINE_EVENT_KINDS, in the same order as src/shared/types.ts.
 *
 * Ten kinds, up from eight: `tool_call` and `correlation` joined the closed set
 * when the agent gained tools and a commander. They arrive in the EXISTING
 * `timeline-event` frame - no new WebSocket type was added, so the five
 * server-to-client types below are untouched and this cost one reducer branch
 * and one renderer branch rather than a wider protocol.
 */
export const TIMELINE_EVENT_KINDS = [
  "human_message",
  "agent_message",
  "workflow_progress",
  "tool_call",
  "hypothesis",
  "draft_update",
  "approval_decision",
  "published_update",
  "correlation",
  "error"
];

export const KIND_LABELS = {
  human_message: "On-call",
  agent_message: "Agent",
  workflow_progress: "Workflow",
  tool_call: "Tool",
  hypothesis: "Hypothesis",
  draft_update: "Draft",
  approval_decision: "Decision",
  published_update: "Published",
  correlation: "Fleet",
  error: "Error"
};

/**
 * The five tools the model may choose from. A closed set, mirrored by hand like
 * everything else here. A name OUTSIDE this set must still render - the model
 * can invent one, and a console that throws on a hallucinated tool name is a
 * console that dies exactly when it is most needed.
 */
export const TOOL_NAMES = [
  "escalate_severity",
  "get_error_rate",
  "get_queue_health",
  "get_recent_deploys",
  "search_past_incidents"
];

/** Human labels for the bound five. Only used for display, never for routing. */
export const TOOL_LABELS = {
  escalate_severity: "Escalate severity",
  get_error_rate: "Error rate",
  get_queue_health: "Queue health",
  get_recent_deploys: "Recent deploys",
  search_past_incidents: "Past incidents"
};

/** The bound correlation outcomes. `unavailable` is an outcome, not an error. */
export const FLEET_OUTCOMES = ["correlated", "independent", "unavailable"];

/** The exactly-five server-to-client types the reducer must be exhaustive over. */
export const SERVER_MESSAGE_TYPES = [
  "incident-opened",
  "timeline-event",
  "workflow-progress",
  "status-changed",
  "error"
];

/** The exactly-three client-to-server types this page is allowed to send. */
export const CLIENT_MESSAGE_TYPES = ["human-message", "approve", "reject"];

/** The default room, per the bound Durable Object instance naming decision. */
export const DEFAULT_ROOM = "default";

/** The commander's view: every room's open incidents and the ties it has drawn. */
export const FLEET_URL = "/api/fleet";

/**
 * How often to ask for it.
 *
 * Polling rather than a new frame type, because no new frame type was added.
 * 15s is chosen against what the request costs: the commander answers from its
 * own SQLite tables with no inference, so this spends no model tokens and no
 * neurons - but it is still a Durable Object wake-up, so it is not a second
 * either. Fast enough that a correlation drawn while you watch appears without
 * a reload, slow enough to be invisible in a log.
 */
export const FLEET_POLL_MS = 15_000;

// ---------------------------------------------------------------------------
// DOM hook names - the single source of truth for index.html and for init()
// ---------------------------------------------------------------------------

/**
 * Element ids used by index.html. Recorded as the bound value of the open
 * subject "front end dom hook names".
 */
export const IDS = {
  connection: "connection-status",
  errorBanner: "error-banner",
  incidentCard: "incident-card",
  timeline: "timeline",
  reportForm: "report-form",
  reportInput: "report-input",
  reportSubmit: "report-submit",
  workflowSteps: "workflow-steps",
  approvalPanel: "approval-panel",
  rejectReason: "reject-reason",
  approveButton: "approve-button",
  rejectButton: "reject-button",
  fleetPanel: "fleet-panel",
  fleetBody: "fleet-body"
};

/**
 * Class hooks inside the containers above. These are NOT ids: the incident
 * card, the step list and the timeline are re-rendered wholesale from the
 * render helpers, so anything inside them is addressed by class and by
 * data-attribute rather than by an id that would be destroyed on every paint.
 */
export const CLASSES = {
  step: "step",
  event: "event",
  badgeSeverity: "badge severity",
  badgeStatus: "badge status",
  incidentTitle: "incident-title",
  approvalPrompt: "approval-prompt",
  toolCall: "tool-call",
  fleetLink: "fleet-link"
};

/** data-* attribute names carrying visual state. */
export const DATA_ATTRS = {
  connection: "data-connection",
  severity: "data-severity",
  status: "data-status",
  step: "data-step",
  progress: "data-progress",
  awaiting: "data-awaiting",
  kind: "data-kind",
  active: "data-active",
  ok: "data-ok",
  outcome: "data-outcome",
  correlated: "data-correlated",
  unknownTool: "data-unknown-tool"
};

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** HTML-escape a value for interpolation into markup. Never returns undefined. */
export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Epoch milliseconds -> a short wall-clock stamp. Formatting for humans happens
 * only here, in the browser, per the bound timestamp decision: the wire is
 * always an integer.
 */
export function formatTime(epochMs) {
  if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return "--:--:--";
  const d = new Date(epochMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** The room name from a query string, defaulting to the bound literal "default". */
export function roomFromSearch(search) {
  const raw = String(search ?? "");
  const match = /[?&]room=([^&]*)/.exec(raw);
  if (!match || match[1] === "") return DEFAULT_ROOM;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return DEFAULT_ROOM;
  }
}

/**
 * The agent WebSocket URL, built from `location` so one page works on
 * localhost and on *.workers.dev. wss: when the page is https, ws: otherwise.
 */
export function agentSocketUrl(loc, room = DEFAULT_ROOM) {
  const scheme = loc && loc.protocol === "https:" ? "wss:" : "ws:";
  const host = (loc && loc.host) || "localhost";
  return `${scheme}//${host}/agents/incident-agent/${encodeURIComponent(room)}`;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/**
 * The whole UI state. All six steps exist from the first frame so the progress
 * list can be drawn before any workflow-progress arrives.
 */
export function initialState() {
  // Object.fromEntries rather than a mutated literal: it is one expression, and
  // it gives the map an index signature so `steps[step]` type-checks from .ts.
  const steps = Object.fromEntries(
    WORKFLOW_STEPS.map((step) => [step, { status: "pending", detail: null }])
  );
  return {
    connection: "connecting",
    incidentId: null,
    incident: null,
    workflowId: null,
    steps,
    timeline: [],
    error: null,
    // The commander's view, as last polled. `null` until a poll succeeds, which
    // is also what keeps the fleet panel off the screen on a single-room day.
    fleet: null
  };
}

/** A connection-state transition. Not a server message, so not part of reduce(). */
export function setConnection(state, connection) {
  if (state.connection === connection) return state;
  return { ...state, connection };
}

/**
 * Fold a GET /api/fleet body into the state.
 *
 * Not part of reduce() for the same reason setConnection is not: it is not a
 * WebSocket frame. The protocol did not widen for the fleet view, so the fleet
 * view arrives over HTTP and enters the state through its own door.
 */
export function setFleet(state, payload) {
  return { ...state, fleet: normaliseFleet(payload) };
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parse a raw WebSocket frame into the bound two-key envelope, or null.
 * A frame that is not JSON, or not {type, data}, is dropped rather than thrown.
 */
export function parseFrame(raw) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  if (typeof parsed.type !== "string") return null;
  if (!isObject(parsed.data)) return null;
  return { type: parsed.type, data: parsed.data };
}

/**
 * Does this frame concern the incident currently on screen?
 *
 * One room can hold many incidents (bound: one IncidentAgent per room), so a
 * frame for a different incident is ignored rather than mixed in. With nothing
 * on screen yet, the frame's incident is adopted.
 */
function concernsCurrent(state, incidentId) {
  if (typeof incidentId !== "string" || incidentId === "") return false;
  return state.incidentId === null || state.incidentId === incidentId;
}

/**
 * reduce(state, message) -> next state.
 *
 * Exhaustive over the five bound server-to-client types. An unknown type (or a
 * malformed frame) returns the state unchanged and never throws - a sixth type
 * invented upstream must not take the console down.
 */
export function reduce(state, message) {
  const frame = parseFrame(message);
  if (!frame) return state;
  const { type, data } = frame;

  switch (type) {
    case "incident-opened": {
      if (typeof data.incidentId !== "string" || data.incidentId === "") return state;
      // A different incident takes over the console: steps and timeline reset.
      const fresh = state.incidentId !== null && state.incidentId !== data.incidentId;
      const base = fresh ? initialState() : state;
      return {
        ...base,
        connection: state.connection,
        incidentId: data.incidentId,
        incident: {
          incidentId: data.incidentId,
          title: typeof data.title === "string" ? data.title : "(untitled incident)",
          severity: SEVERITIES.includes(data.severity) ? data.severity : null,
          status: INCIDENT_STATUSES.includes(data.status) ? data.status : "new",
          createdAt: typeof data.createdAt === "number" ? data.createdAt : null
        },
        error: null
      };
    }

    case "timeline-event": {
      if (!concernsCurrent(state, data.incidentId)) return state;
      const event = data.event;
      if (!isObject(event)) return state;
      const normalised = {
        id: typeof event.id === "number" ? event.id : null,
        incidentId: data.incidentId,
        kind: TIMELINE_EVENT_KINDS.includes(event.kind) ? event.kind : "agent_message",
        body: typeof event.body === "string" ? event.body : "",
        meta: isObject(event.meta) ? event.meta : null,
        createdAt: typeof event.createdAt === "number" ? event.createdAt : null
      };
      // Replay after a reconnect re-sends events: ids dedupe them.
      const existing =
        normalised.id === null
          ? -1
          : state.timeline.findIndex((e) => e.id === normalised.id);
      const timeline =
        existing === -1
          ? [...state.timeline, normalised]
          : state.timeline.map((e, i) => (i === existing ? normalised : e));
      return { ...state, incidentId: data.incidentId, timeline };
    }

    case "workflow-progress": {
      if (!concernsCurrent(state, data.incidentId)) return state;
      if (!WORKFLOW_STEPS.includes(data.step)) return state;
      if (!PROGRESS_STATUSES.includes(data.status)) return state;
      return {
        ...state,
        incidentId: data.incidentId,
        workflowId: typeof data.workflowId === "string" ? data.workflowId : state.workflowId,
        steps: {
          ...state.steps,
          [data.step]: {
            status: data.status,
            detail: typeof data.detail === "string" ? data.detail : null
          }
        }
      };
    }

    case "status-changed": {
      if (!concernsCurrent(state, data.incidentId)) return state;
      if (!INCIDENT_STATUSES.includes(data.status)) return state;
      const incident = state.incident
        ? { ...state.incident, status: data.status }
        : {
            incidentId: data.incidentId,
            title: "(incident in progress)",
            severity: null,
            status: data.status,
            createdAt: null
          };
      return { ...state, incidentId: data.incidentId, incident };
    }

    case "error": {
      return {
        ...state,
        error: {
          code: typeof data.code === "string" ? data.code : "UPSTREAM_FAILED",
          message: typeof data.message === "string" ? data.message : "Something failed upstream."
        }
      };
    }

    default:
      // A type outside the bound five. Ignored, loudly in the console only.
      return state;
  }
}

// ---------------------------------------------------------------------------
// The approval gate
// ---------------------------------------------------------------------------

/**
 * Is the incident really waiting on the human right now?
 *
 * Both edges count: the incident status reaching awaiting_approval, and the
 * await-approval step reporting `running`. A terminal status closes the gate
 * whatever the step list says.
 */
export function isAwaitingApproval(state) {
  if (!state.incidentId) return false;
  const status = state.incident ? state.incident.status : null;
  if (TERMINAL_STATUSES.includes(status)) return false;
  if (status === "awaiting_approval") return true;
  return state.steps["await-approval"].status === "running";
}

/**
 * Turn a click on approve or reject into the frame to send, or into the reason
 * it cannot be sent.
 *
 * A rejection REQUIRES a reason: POST /api/incidents/:id/decision answers 400
 * without one, so the UI refuses locally rather than making the round trip.
 */
export function decisionMessage(state, approved, reason) {
  if (!isAwaitingApproval(state)) {
    return {
      ok: false,
      code: "CONFLICT",
      message: "This incident is not awaiting approval."
    };
  }
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (!approved && trimmed === "") {
    return {
      ok: false,
      code: "BAD_REQUEST",
      message: "A rejection needs a reason."
    };
  }
  const data = { incidentId: state.incidentId };
  if (trimmed !== "") data.reason = trimmed;
  return { ok: true, message: { type: approved ? "approve" : "reject", data } };
}

/** The frame for the on-call human's free-text report, or a refusal if empty. */
export function humanMessage(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed === "") {
    return { ok: false, code: "BAD_REQUEST", message: "Describe the incident first." };
  }
  return { ok: true, message: { type: "human-message", data: { text: trimmed } } };
}

// ---------------------------------------------------------------------------
// Render helpers - all of these RETURN strings. None of them touch the DOM.
// ---------------------------------------------------------------------------

/**
 * Steps whose full text now has a card of its own in the timeline.
 *
 * The rail is a status column: which step, and is it done. It is the narrowest
 * column on the page, and when it also carried the drafts it became the
 * longest - a 1,000-character hypothesis set in a 200px measure, beside an
 * empty timeline. The server now emits `hypothesis` and `draft_update` events,
 * so the text has a wide home and the rail can go back to being a rail.
 *
 * Only these two are shortened. `collect-signals` keeps its full detail here,
 * because the signal bundle has no card anywhere else and clipping it would
 * lose it from the UI rather than move it.
 */
const STEPS_WITH_A_CARD = new Set(["draft-hypothesis", "draft-update"]);

/** How much of a drafted step's text the rail shows before the card takes over. */
const RAIL_DETAIL_LIMIT = 110;

/** The six-row progress list. Always six rows, in bound order, from frame one. */
export function renderWorkflowSteps(state) {
  const awaiting = isAwaitingApproval(state);
  return WORKFLOW_STEPS.map((step, i) => {
    const { status, detail } = state.steps[step];
    const isGate = step === "await-approval" && awaiting;
    const shown =
      detail && STEPS_WITH_A_CARD.has(step)
        ? truncate(collapseWhitespace(detail), RAIL_DETAIL_LIMIT)
        : detail;
    return [
      `<li class="step" data-step="${escapeHtml(step)}" data-progress="${escapeHtml(status)}"`,
      isGate ? ' data-awaiting="true"' : "",
      ">",
      `<span class="step-index">${i + 1}</span>`,
      `<span class="step-body">`,
      `<span class="step-name">${escapeHtml(STEP_LABELS[step])}</span>`,
      shown ? `<span class="step-detail">${escapeHtml(shown)}</span>` : "",
      `</span>`,
      `<span class="step-state">${escapeHtml(isGate ? "needs you" : status)}</span>`,
      "</li>"
    ].join("");
  }).join("");
}

/** The incident card: id, title, and severity/status encoded as data-attributes. */
export function renderIncidentCard(state) {
  const inc = state.incident;
  if (!inc) {
    return [
      `<p class="empty">No incident open. Describe what is happening and triageon will`,
      ` open one, pull signals, recall similar incidents and draft an update for you to approve.</p>`
    ].join("");
  }
  const severity = inc.severity || "unknown";
  return [
    `<div class="incident-meta">`,
    `<span class="badge severity" data-severity="${escapeHtml(severity)}">${escapeHtml(severity)}</span>`,
    `<span class="badge status" data-status="${escapeHtml(inc.status)}">`,
    escapeHtml(STATUS_LABELS[inc.status] || inc.status),
    `</span>`,
    `</div>`,
    `<h2 class="incident-title">${escapeHtml(inc.title)}</h2>`,
    `<dl class="incident-facts">`,
    `<dt>Incident</dt><dd class="mono">${escapeHtml(inc.incidentId)}</dd>`,
    `<dt>Opened</dt><dd>${escapeHtml(formatTime(inc.createdAt))}</dd>`,
    state.workflowId
      ? `<dt>Workflow</dt><dd class="mono">${escapeHtml(state.workflowId)}</dd>`
      : "",
    `</dl>`
  ].join("");
}

// ---------------------------------------------------------------------------
// Defensive reading
//
// Everything below reads payloads WRITTEN BY OTHER UNITS: the body and meta of
// a tool_call or correlation event, and the body of GET /api/fleet. None of
// those shapes is bound in src/shared/types.ts the way the envelope and the
// closed sets are, so none of them is assumed. Each field is looked for under
// several plausible names and anything unreadable degrades the row rather than
// throwing. A console that white-screens because a sibling unit renamed one key
// is worse than a console that renders a slightly plainer line.
// ---------------------------------------------------------------------------

/** Own-property lookup. Never walks the prototype, so `__proto__` is just a key. */
function own(obj, key) {
  if (!isObject(obj)) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/** The first of `keys` holding a non-empty string, or null. */
function firstString(obj, keys) {
  for (const key of keys) {
    const value = own(obj, key);
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

/** The first of `keys` holding a plain object, or null. */
function firstObject(obj, keys) {
  for (const key of keys) {
    const value = own(obj, key);
    if (isObject(value)) return value;
  }
  return null;
}

/** The first of `keys` holding an array, or null. */
function firstArray(obj, keys) {
  for (const key of keys) {
    const value = own(obj, key);
    if (Array.isArray(value)) return value;
  }
  return null;
}

/** A list of ids from any of `keys`, tolerating a single string in place of one. */
function firstIdList(obj, keys) {
  for (const key of keys) {
    const value = own(obj, key);
    if (Array.isArray(value)) {
      return value.filter((v) => typeof v === "string" && v !== "");
    }
    if (typeof value === "string" && value !== "") return [value];
  }
  return [];
}

/**
 * Every id found under ANY of `keys`, deduped and in key order.
 *
 * Union rather than first-match, because the two correlation shapes in this
 * project name the other incident differently - `FleetCorrelationLink.childId`
 * on the fleet route and `CorrelationVerdict.relatedIncidentIds` on the bound
 * verdict type - and a payload that somehow carried both must not lose half of
 * its relations to whichever key happened to be checked first.
 */
function unionIdList(obj, keys) {
  const out = [];
  for (const key of keys) {
    for (const id of firstIdList(obj, [key])) {
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** Keywords as a list, from an array or the bound space-separated string. */
function keywordList(obj, keys) {
  for (const key of keys) {
    const value = own(obj, key);
    if (Array.isArray(value)) {
      return value.filter((v) => typeof v === "string" && v !== "");
    }
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim().split(/\s+/);
    }
  }
  return [];
}

/** A map lookup that cannot be fooled by an inherited property name. */
function labelFrom(map, key, fallback) {
  const label = own(map, key);
  return typeof label === "string" ? label : fallback;
}

/** Collapse whitespace, for a value going onto a single line. */
export function collapseWhitespace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Shorten to `max` characters with an ellipsis. Never returns undefined. */
export function truncate(value, max = 120) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Any value as one readable string. Cycles and getters cannot throw out of here. */
export function formatValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "(unreadable)";
  }
}

// ---------------------------------------------------------------------------
// tool_call
// ---------------------------------------------------------------------------

/** A bound tool name, or a readable fallback for one the model invented. */
export function toolLabel(name) {
  if (typeof name !== "string" || name === "") return "Tool";
  return labelFrom(TOOL_LABELS, name, name.replaceAll("_", " "));
}

/** Did it work? true / false / null when the payload does not say. */
function readOk(meta) {
  for (const key of ["ok", "success", "succeeded"]) {
    const value = own(meta, key);
    if (typeof value === "boolean") return value;
  }
  const status = firstString(meta, ["status", "outcome"]);
  if (status === "ok" || status === "success" || status === "succeeded") return true;
  if (status === "error" || status === "failed" || status === "failure") return false;
  const error = own(meta, "error");
  if (error !== undefined && error !== null && error !== false) return false;
  return null;
}

/**
 * Read a tool_call event into the fields the row needs.
 *
 * ASSUMED META SHAPE: `ToolResult` from src/shared/types.ts -
 * `{ name, arguments, result, ok }` - because that is what the tool loop is
 * declared to record. Nothing in this project emitted a tool_call event when
 * this was written, so that is an assumption and is treated as one: `args`,
 * `input`, `parameters`, `output`, `response` and `success` are all accepted,
 * and a bound tool name mentioned in the event BODY is enough on its own.
 *
 * Returns null when there is nothing tool-shaped to be found, which is the
 * renderer's signal to fall back to an ordinary timeline row.
 */
export function normaliseToolCall(event, argLimit = 3) {
  const meta = isObject(event) && isObject(event.meta) ? event.meta : {};
  const body = isObject(event) && typeof event.body === "string" ? event.body : "";

  const name =
    firstString(meta, ["name", "tool", "toolName", "tool_name"]) ??
    TOOL_NAMES.find((candidate) => body.includes(candidate)) ??
    null;

  const rawArgs = firstObject(meta, [
    "arguments",
    "args",
    "input",
    "parameters",
    "params"
  ]);

  let result = firstString(meta, ["result", "output", "response", "value"]);
  if (result === null) {
    for (const key of ["result", "output", "response", "value"]) {
      const value = own(meta, key);
      if (value !== undefined && value !== null) {
        result = formatValue(value);
        break;
      }
    }
  }

  const ok = readOk(meta);
  if (name === null && rawArgs === null && result === null && ok === null) return null;

  const entries = rawArgs === null ? [] : Object.entries(rawArgs);
  return {
    name,
    label: toolLabel(name),
    // A name outside the bound five is marked, not refused.
    known: typeof name === "string" && TOOL_NAMES.includes(name),
    args: entries.slice(0, argLimit).map(([key, value]) => ({
      key,
      value: truncate(collapseWhitespace(formatValue(value)), 48)
    })),
    hiddenArgs: Math.max(0, entries.length - argLimit),
    result,
    ok
  };
}

/**
 * One tool call, compactly: the name the model chose, the arguments it chose,
 * and whether it worked - on a single line.
 *
 * Compactness is the whole design here. A triage can make four model turns and
 * several calls per turn, so a row that spent a paragraph each would bury the
 * hypothesis and the draft underneath it. What came back therefore lives in a
 * native <details>: closed it is one truncated line, open it is the full text,
 * and it costs no script and no library.
 *
 * Returns null when the event carries nothing tool-shaped.
 */
export function renderToolCall(event) {
  const call = normaliseToolCall(event);
  if (!call) return null;

  const ok = call.ok === null ? "unknown" : call.ok ? "true" : "false";
  const outcome = call.ok === null ? "ran" : call.ok ? "ok" : "failed";

  const args = call.args
    .map(({ key, value }) =>
      [
        `<span class="tool-arg">`,
        `<span class="tool-arg-key">${escapeHtml(key)}</span>`,
        `<span class="tool-arg-value">${escapeHtml(value)}</span>`,
        `</span>`
      ].join("")
    )
    .join("");

  const preview = call.result === null ? "" : truncate(collapseWhitespace(call.result), 90);

  return [
    `<div class="tool-call" data-ok="${ok}"`,
    call.known ? "" : ' data-unknown-tool="true"',
    ">",
    `<code class="tool-name">${escapeHtml(call.name ?? "(unnamed tool)")}</code>`,
    args === "" ? "" : `<span class="tool-args">${args}</span>`,
    call.hiddenArgs > 0 ? `<span class="tool-more">+${call.hiddenArgs}</span>` : "",
    `<span class="tool-outcome">${escapeHtml(outcome)}</span>`,
    `</div>`,
    call.result === null
      ? ""
      : // A result that already fits on the line gets the line, not a
        // disclosure triangle that opens onto the same text.
        preview === call.result
        ? `<p class="tool-result-line">${escapeHtml(preview === "" ? "(empty result)" : preview)}</p>`
        : [
            `<details class="tool-result">`,
            `<summary class="tool-result-head">`,
            escapeHtml(preview === "" ? "(empty result)" : preview),
            `</summary>`,
            `<pre class="tool-result-body">${escapeHtml(call.result)}</pre>`,
            `</details>`
          ].join("")
  ].join("");
}

// ---------------------------------------------------------------------------
// correlation
// ---------------------------------------------------------------------------

/**
 * Read a correlation event: which incidents the commander tied together, and
 * which way the verdict went.
 *
 * ASSUMED META SHAPE: `CorrelationVerdict` from src/shared/types.ts -
 * `{ correlated, parentId, relatedIncidentIds, note }` - with the bound
 * outcome enum (correlated / independent / unavailable) accepted under `outcome`
 * or `status` as well. The sentence itself is the event body, written in code by
 * the commander, so it is rendered as the body and never reconstructed here.
 */
export function normaliseCorrelation(event) {
  const meta = isObject(event) && isObject(event.meta) ? event.meta : {};

  let outcome = firstString(meta, ["outcome", "status", "verdict"]);
  if (outcome !== null && !FLEET_OUTCOMES.includes(outcome)) outcome = null;
  if (outcome === null) {
    const flag = own(meta, "correlated");
    if (flag === true) outcome = "correlated";
    else if (flag === false) outcome = "independent";
  }

  const parentId = firstString(meta, ["parentId", "parent_id", "parent"]);
  const related = unionIdList(meta, [
    // VERIFIED against FleetCorrelationLink in src/fleet/store.ts: the fleet
    // route states a correlation as a parent/child PAIR, not as a group.
    "childId",
    "child_id",
    "child",
    // CorrelationVerdict in src/shared/types.ts, for the timeline-event meta.
    "relatedIncidentIds",
    "related_incident_ids",
    "relatedIds",
    "related",
    "incidentIds",
    "members"
  ]).filter((id) => id !== parentId);

  return {
    outcome,
    parentId,
    related,
    /**
     * The keywords the two incidents shared when the tie was drawn. This is the
     * evidence behind the verdict, and the commander's rule is deterministic
     * (two shared keywords inside fifteen minutes), so showing them lets anyone
     * check its arithmetic instead of taking the correlation on trust.
     */
    keywords: keywordList(meta, ["sharedKeywords", "shared_keywords", "keywords"]),
    rooms: firstIdList(meta, ["rooms", "room"]),
    note: isObject(event) && typeof event.body === "string" ? event.body : ""
  };
}

/** The ids and rooms under a correlation row. Empty string when there are none. */
function renderCorrelationDetail(link) {
  const ids = [...(link.parentId ? [link.parentId] : []), ...link.related];
  if (ids.length === 0 && link.rooms.length === 0 && link.keywords.length === 0) return "";
  return [
    `<div class="fleet-link">`,
    link.parentId
      ? `<span class="fleet-link-label">parent</span><code class="fleet-id">${escapeHtml(link.parentId)}</code>`
      : "",
    link.related.length > 0
      ? [
          `<span class="fleet-link-label">with</span>`,
          link.related
            .map((id) => `<code class="fleet-id">${escapeHtml(id)}</code>`)
            .join("")
        ].join("")
      : "",
    link.rooms.length > 0
      ? link.rooms
          .map((room) => `<span class="fleet-room">${escapeHtml(room)}</span>`)
          .join("")
      : "",
    link.keywords.length > 0
      ? [
          `<span class="fleet-link-label">on</span>`,
          link.keywords
            .slice(0, 6)
            .map((kw) => `<span class="fleet-keyword">${escapeHtml(kw)}</span>`)
            .join("")
        ].join("")
      : "",
    `</div>`
  ].join("");
}

// ---------------------------------------------------------------------------
// The timeline
// ---------------------------------------------------------------------------

/** The header label for a row. A tool call names the tool it chose. */
export function eventKindLabel(event) {
  const kind = isObject(event) && typeof event.kind === "string" ? event.kind : "";
  const base = labelFrom(KIND_LABELS, kind, kind);
  if (kind === "tool_call") {
    const call = normaliseToolCall(event);
    if (call && call.name !== null) return `${base} · ${call.label}`;
  }
  return base;
}

/**
 * One timeline row.
 *
 * The switch is exhaustive over all TEN bound kinds: eight of them are an
 * ordinary row and say so explicitly rather than by omission, so adding an
 * eleventh is a visible gap in this function rather than a silent fallthrough.
 * `default` keeps an unknown kind rendering as a plain row - the reducer
 * already normalises one, and this is the second line of defence.
 */
export function renderTimelineEvent(event) {
  const kind = isObject(event) && typeof event.kind === "string" ? event.kind : "agent_message";
  let body = isObject(event) && typeof event.body === "string" ? event.body : "";
  let attrs = "";
  let extras = "";

  switch (kind) {
    case "tool_call": {
      const row = renderToolCall(event);
      if (row !== null) {
        extras = row;
        // The compact row already names the tool, its arguments and its
        // outcome. Printing the prose body above it as well is exactly what
        // would drown a five-call investigation, so it is dropped - but only
        // when the row rendered, so a meta shape we could not read still shows
        // its text rather than nothing at all.
        body = "";
      }
      break;
    }

    case "correlation": {
      const link = normaliseCorrelation(event);
      if (link.outcome !== null) attrs += ` data-outcome="${escapeHtml(link.outcome)}"`;
      extras = renderCorrelationDetail(link);
      break;
    }

    case "human_message":
    case "agent_message":
    case "workflow_progress":
    case "hypothesis":
    case "draft_update":
    case "approval_decision":
    case "published_update":
    case "error":
      // Body and kind are the whole row for these eight.
      break;

    default:
      // A kind invented upstream. It renders; it does not throw.
      break;
  }

  return [
    `<li class="event" data-kind="${escapeHtml(kind)}"${attrs}>`,
    `<div class="event-head">`,
    `<span class="event-kind">${escapeHtml(eventKindLabel(event))}</span>`,
    `<time class="event-time">${escapeHtml(formatTime(isObject(event) ? event.createdAt : null))}</time>`,
    `</div>`,
    body === "" ? "" : `<p class="event-body">${escapeHtml(body)}</p>`,
    extras,
    `</li>`
  ].join("");
}

/** The timeline, newest last, each row tagged with its bound event kind. */
export function renderTimeline(state) {
  if (state.timeline.length === 0) {
    return `<li class="empty">Nothing yet. The timeline fills as the agent works.</li>`;
  }
  return state.timeline.map((e) => renderTimelineEvent(e)).join("");
}

// ---------------------------------------------------------------------------
// The fleet panel
// ---------------------------------------------------------------------------

/**
 * Normalise a GET /api/fleet body.
 *
 * THE SHAPE IS AN ASSUMPTION. src/fleet/ did not exist when this was written,
 * so this is read from what IS bound: `FleetReport` and `CorrelationVerdict` in
 * src/shared/types.ts, and the `fleet_incidents` / `fleet_correlations` columns
 * in the contract. The assumed body is
 *
 *   { incidents: FleetReport[], correlations: (CorrelationVerdict & {parentId})[] }
 *
 * and because it is an assumption it is never required: the arrays are accepted
 * under `incidents` / `reports` / `open` / `openIncidents` / `open_incidents`
 * and `correlations` / `correlated` / `links` / `groups`, a bare array is read
 * as the incident list, snake_case fields are read alongside camelCase, a lone
 * verdict object is read as a one-element list, and a body that matches none of
 * that comes back `{ ok: false }` with empty lists. This function does not
 * throw for ANY input.
 */
export function normaliseFleet(payload) {
  const unreadable = (error) => ({ ok: false, incidents: [], correlations: [], error });

  if (payload === null || payload === undefined) return unreadable("No fleet view yet.");

  // The bound API error body, arriving where a view was expected.
  if (isObject(payload) && isObject(payload.error)) {
    const code = firstString(payload.error, ["code"]) ?? "UPSTREAM_FAILED";
    const message = firstString(payload.error, ["message"]) ?? "The fleet view failed.";
    return unreadable(`${code}: ${message}`);
  }

  let incidentsRaw = null;
  let correlationsRaw = null;

  if (Array.isArray(payload)) {
    // A bare array is the open set; there is nowhere else for it to be.
    incidentsRaw = payload;
  } else if (isObject(payload)) {
    incidentsRaw = firstArray(payload, [
      "incidents",
      "reports",
      "open",
      "openIncidents",
      "open_incidents"
    ]);
    correlationsRaw = firstArray(payload, [
      "correlations",
      "correlated",
      "links",
      "groups"
    ]);
    // A single verdict rather than a list of them.
    if (correlationsRaw === null) {
      const one = firstObject(payload, ["correlation", "verdict"]);
      if (one !== null) correlationsRaw = [one];
    }
  }

  if (incidentsRaw === null && correlationsRaw === null) {
    return unreadable("The fleet view returned a shape this console does not recognise.");
  }

  const incidents = (incidentsRaw ?? [])
    .map((raw) => {
      if (!isObject(raw)) return null;
      const incidentId = firstString(raw, ["incidentId", "incident_id", "id"]);
      const title = firstString(raw, ["title", "summary", "name"]);
      if (incidentId === null && title === null) return null;
      const severity = firstString(raw, ["severity", "sev"]);
      const status = firstString(raw, ["status", "state"]);
      const openedAt = [
        own(raw, "openedAt"),
        own(raw, "opened_at"),
        own(raw, "createdAt"),
        own(raw, "created_at")
      ].find((v) => typeof v === "number" && Number.isFinite(v));
      return {
        incidentId,
        room: firstString(raw, ["room", "roomName", "room_name"]),
        title: title ?? incidentId,
        severity: severity !== null && SEVERITIES.includes(severity) ? severity : null,
        status: status !== null && INCIDENT_STATUSES.includes(status) ? status : null,
        keywords: firstString(raw, ["keywords"]),
        openedAt: openedAt === undefined ? null : openedAt
      };
    })
    .filter((i) => i !== null);

  const correlations = (correlationsRaw ?? [])
    .map((raw) => {
      if (!isObject(raw)) return null;
      const link = normaliseCorrelation({ kind: "correlation", body: "", meta: raw });
      // VERIFIED: FleetCorrelationLink carries no sentence - it is a pair plus
      // the keywords that tied it. The commander's prose lives in the
      // correlation TIMELINE event instead, so when the route gave us no note
      // the row states the evidence rather than inventing a sentence.
      const note = firstString(raw, ["note", "reason", "body"]) ?? "";
      const incidentIds = [...new Set([...(link.parentId ? [link.parentId] : []), ...link.related])];
      if (incidentIds.length === 0) return null;
      return { ...link, note, incidentIds };
    })
    .filter((c) => c !== null && c.outcome !== "independent");

  return { ok: true, incidents, correlations, error: null };
}

/**
 * What the fleet panel has to say right now.
 *
 * `empty` is the panel's whole visibility rule. During an incident an empty
 * panel insisting on its own existence is worse than no panel, so when there is
 * no other room and no correlation this renders to nothing and init() hides the
 * element outright. A fleet view that came back unreadable is NOT shown here
 * either - that is a developer's problem, logged to the console, not something
 * to put in front of someone being paged.
 */
export function fleetModel(state) {
  const fleet = isObject(state.fleet)
    ? state.fleet
    : { ok: false, incidents: [], correlations: [], error: null };
  const current = state.incidentId;

  // Other rooms' OPEN incidents. This room's own incident is not news here, and
  // neither is one that has already been published, rejected or failed.
  const elsewhere = fleet.incidents.filter(
    (i) =>
      i.incidentId !== current &&
      !(i.status !== null && TERMINAL_STATUSES.includes(i.status))
  );

  const mine =
    current === null
      ? []
      : fleet.correlations.filter((c) => c.incidentIds.includes(current));
  const others = fleet.correlations.filter((c) => !mine.includes(c));

  // A correlation that arrived over the socket, in the existing timeline-event
  // frame. It is the live signal; the poll is the wider picture.
  const live = state.timeline.filter(
    (e) => e.kind === "correlation" && normaliseCorrelation(e).outcome !== "independent"
  );

  const rooms = [...new Set(elsewhere.map((i) => i.room).filter((r) => r !== null))];

  return {
    ok: fleet.ok === true,
    error: fleet.error ?? null,
    elsewhere,
    rooms,
    mine,
    others,
    live,
    /** True when this incident is part of something bigger, by either route. */
    correlated: mine.length > 0 || live.length > 0,
    empty:
      elsewhere.length === 0 && mine.length === 0 && others.length === 0 && live.length === 0
  };
}

/** One row for another room's open incident. */
function renderFleetIncident(incident) {
  return [
    `<li class="fleet-incident"`,
    incident.severity ? ` data-severity="${escapeHtml(incident.severity)}"` : "",
    incident.status ? ` data-status="${escapeHtml(incident.status)}"` : "",
    ">",
    `<span class="fleet-room">${escapeHtml(incident.room ?? "unknown room")}</span>`,
    `<span class="fleet-incident-title">${escapeHtml(truncate(collapseWhitespace(incident.title), 70))}</span>`,
    incident.severity
      ? `<span class="badge severity" data-severity="${escapeHtml(incident.severity)}">${escapeHtml(incident.severity)}</span>`
      : "",
    `</li>`
  ].join("");
}

/**
 * The fleet panel.
 *
 * Returns "" when there is nothing to say, which is the signal to hide the
 * element. When there IS something, the first thing in it is a single sentence
 * saying whether this incident is part of a wider event - that sentence is the
 * at-a-glance answer, and everything under it is the evidence for it.
 */
export function renderFleetPanel(state) {
  const model = fleetModel(state);
  if (model.empty) return "";

  const lede = model.correlated
    ? "This incident is part of something bigger."
    : model.elsewhere.length === 1
      ? "One other room has an open incident."
      : `${model.elsewhere.length} other rooms have open incidents.`;

  // Prefer the live socket verdict's wording; fall back to the polled note.
  const links = model.correlated
    ? [
        ...model.live.map((e) => normaliseCorrelation(e)),
        ...model.mine.filter(
          (c) => !model.live.some((e) => normaliseCorrelation(e).parentId === c.parentId)
        )
      ]
    : [];

  return [
    `<p class="fleet-lede">${escapeHtml(lede)}</p>`,

    links.length === 0
      ? ""
      : [
          `<ul class="fleet-links">`,
          links
            .map((link) =>
              [
                `<li class="fleet-link-row"`,
                link.outcome ? ` data-outcome="${escapeHtml(link.outcome)}"` : "",
                ">",
                link.note === ""
                  ? ""
                  : `<p class="fleet-note">${escapeHtml(link.note)}</p>`,
                renderCorrelationDetail(link),
                `</li>`
              ].join("")
            )
            .join(""),
          `</ul>`
        ].join(""),

    model.elsewhere.length === 0
      ? ""
      : [
          `<h3 class="fleet-subhead">Open elsewhere</h3>`,
          `<ul class="fleet-incidents">`,
          model.elsewhere.map(renderFleetIncident).join(""),
          `</ul>`
        ].join(""),

    model.others.length > 0 && !model.correlated
      ? `<p class="fleet-aside">${escapeHtml(
          model.others.length === 1
            ? "1 correlation drawn between other rooms."
            : `${model.others.length} correlations drawn between other rooms.`
        )}</p>`
      : ""
  ].join("");
}

/** Should the fleet panel element be hidden? The one visibility rule. */
export function fleetPanelHidden(state) {
  return fleetModel(state).empty;
}

/** The one-line prompt above the approve/reject controls. */
export function renderApprovalPrompt(state) {
  if (isAwaitingApproval(state)) {
    return "The draft update is ready. Approve it to publish, or reject it with a reason.";
  }
  const status = state.incident ? state.incident.status : null;
  if (status === "published") return "Published. Nothing left to decide.";
  if (status === "rejected") return "Rejected. The draft was not published.";
  if (status === "failed")
    return "This triage failed. If it timed out at the gate, the draft was never published.";
  return "Idle until the agent has an update to approve.";
}

/** The connection pill's label. */
export function renderConnection(state) {
  if (state.connection === "open") return "live";
  if (state.connection === "connecting") return "connecting";
  return "offline";
}

/** The error banner, empty string when there is nothing wrong. */
export function renderError(state) {
  if (!state.error) return "";
  return [
    `<span class="error-code mono">${escapeHtml(state.error.code)}</span>`,
    `<span class="error-message">${escapeHtml(state.error.message)}</span>`
  ].join("");
}

// ---------------------------------------------------------------------------
// init() - the ONLY function in this file that touches the DOM
// ---------------------------------------------------------------------------

/**
 * Wire the page up. index.html calls this from an inline module script; nothing
 * above this line reads `document`, which is what lets the test suite import
 * this module inside a Workers runtime with no DOM at all.
 */
export function init(doc = globalThis.document, loc = globalThis.location) {
  let state = initialState();
  let socket = null;
  let localNotice = null;

  const el = (id) => doc.getElementById(id);
  const nodes = {
    connection: el(IDS.connection),
    reportForm: el(IDS.reportForm),
    reportInput: el(IDS.reportInput),
    reportSubmit: el(IDS.reportSubmit),
    incidentCard: el(IDS.incidentCard),
    workflowSteps: el(IDS.workflowSteps),
    timeline: el(IDS.timeline),
    approvalPanel: el(IDS.approvalPanel),
    rejectReason: el(IDS.rejectReason),
    approveButton: el(IDS.approveButton),
    rejectButton: el(IDS.rejectButton),
    errorBanner: el(IDS.errorBanner),
    fleetPanel: el(IDS.fleetPanel),
    fleetBody: el(IDS.fleetBody)
  };

  function render() {
    const awaiting = isAwaitingApproval(state);

    if (nodes.connection) {
      nodes.connection.textContent = renderConnection(state);
      nodes.connection.setAttribute(DATA_ATTRS.connection, state.connection);
    }
    if (nodes.incidentCard) nodes.incidentCard.innerHTML = renderIncidentCard(state);
    if (nodes.workflowSteps) nodes.workflowSteps.innerHTML = renderWorkflowSteps(state);
    if (nodes.timeline) {
      const pinned =
        nodes.timeline.scrollHeight - nodes.timeline.scrollTop - nodes.timeline.clientHeight < 80;
      nodes.timeline.innerHTML = renderTimeline(state);
      if (pinned) nodes.timeline.scrollTop = nodes.timeline.scrollHeight;
    }
    if (nodes.approvalPanel) {
      nodes.approvalPanel.setAttribute(DATA_ATTRS.active, awaiting ? "true" : "false");
      const prompt = nodes.approvalPanel.querySelector(".approval-prompt");
      if (prompt) prompt.textContent = renderApprovalPrompt(state);
    }
    // The controls are actionable only while the gate is genuinely open.
    if (nodes.approveButton) nodes.approveButton.disabled = !awaiting;
    if (nodes.rejectButton) nodes.rejectButton.disabled = !awaiting;
    if (nodes.rejectReason) nodes.rejectReason.disabled = !awaiting;

    // The fleet panel is present only when it has something to say. Hiding the
    // element rather than emptying it is what keeps an idle console quiet.
    if (nodes.fleetPanel) {
      const fleetHtml = renderFleetPanel(state);
      if (nodes.fleetBody) nodes.fleetBody.innerHTML = fleetHtml;
      nodes.fleetPanel.hidden = fleetHtml === "";
      nodes.fleetPanel.setAttribute(
        DATA_ATTRS.correlated,
        fleetModel(state).correlated ? "true" : "false"
      );
    }

    if (nodes.errorBanner) {
      const shown = localNotice
        ? [
            `<span class="error-code mono">${escapeHtml(localNotice.code)}</span>`,
            `<span class="error-message">${escapeHtml(localNotice.message)}</span>`
          ].join("")
        : renderError(state);
      nodes.errorBanner.innerHTML = shown;
      nodes.errorBanner.hidden = shown === "";
    }
    if (nodes.reportSubmit) nodes.reportSubmit.disabled = state.connection !== "open";
  }

  function notice(result) {
    localNotice = result ? { code: result.code, message: result.message } : null;
    render();
  }

  function send(frame) {
    if (!socket || socket.readyState !== 1) {
      notice({ code: "CONFLICT", message: "Not connected yet." });
      return false;
    }
    socket.send(JSON.stringify(frame));
    localNotice = null;
    return true;
  }

  function connect() {
    const room = roomFromSearch(loc.search);
    socket = new WebSocket(agentSocketUrl(loc, room));
    socket.addEventListener("open", () => {
      state = setConnection(state, "open");
      render();
    });
    socket.addEventListener("message", (ev) => {
      state = reduce(state, ev.data);
      render();
    });
    socket.addEventListener("close", () => {
      state = setConnection(state, "closed");
      render();
      // One unobtrusive retry loop; an on-call page that stays dead is useless.
      setTimeout(connect, 2000);
    });
    socket.addEventListener("error", () => {
      state = setConnection(state, "closed");
      render();
    });
  }

  /**
   * Ask the commander what it can see across every room.
   *
   * Polling, because the protocol did not widen: no new frame type was added
   * for the fleet, so the wider picture comes over HTTP while a correlation
   * concerning THIS incident still arrives live in the existing timeline-event
   * frame. Two routes to the same panel, and the live one wins the wording.
   *
   * A failed or unreadable poll deliberately leaves the last good view in
   * place: a blink of connectivity must not blank a panel that is telling an
   * operator their incident is part of a wider event. The commander being
   * unreachable is never put in the error banner either - it is a correlation
   * aid, not a dependency, and the triage in this room does not need it.
   */
  async function pollFleet() {
    try {
      const res = await fetch(FLEET_URL, { headers: { accept: "application/json" } });
      if (!res.ok) return;
      const next = setFleet(state, await res.json());
      if (!next.fleet || next.fleet.ok !== true) {
        // A shape this console cannot read is a developer's problem, not an
        // operator's. It goes to the console and nowhere near the screen.
        console.warn("triageon: unusable GET /api/fleet body -", next.fleet && next.fleet.error);
        return;
      }
      state = next;
      render();
    } catch {
      // Nothing to add; the panel keeps whatever it last knew.
    }
  }

  if (nodes.reportForm) {
    nodes.reportForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const result = humanMessage(nodes.reportInput ? nodes.reportInput.value : "");
      if (!result.ok) return notice(result);
      if (send(result.message) && nodes.reportInput) nodes.reportInput.value = "";
    });
  }
  if (nodes.reportInput) {
    nodes.reportInput.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        if (nodes.reportForm) nodes.reportForm.requestSubmit();
      }
    });
  }
  if (nodes.approveButton) {
    nodes.approveButton.addEventListener("click", () => {
      const result = decisionMessage(state, true, nodes.rejectReason ? nodes.rejectReason.value : "");
      if (!result.ok) return notice(result);
      if (send(result.message) && nodes.rejectReason) nodes.rejectReason.value = "";
    });
  }
  if (nodes.rejectButton) {
    nodes.rejectButton.addEventListener("click", () => {
      const result = decisionMessage(state, false, nodes.rejectReason ? nodes.rejectReason.value : "");
      if (!result.ok) return notice(result);
      if (send(result.message) && nodes.rejectReason) nodes.rejectReason.value = "";
    });
  }

  render();
  connect();
  pollFleet();
  const fleetTimer = setInterval(pollFleet, FLEET_POLL_MS);

  return { getState: () => state, render, refreshFleet: pollFleet, fleetTimer };
}
