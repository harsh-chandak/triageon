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

export const TIMELINE_EVENT_KINDS = [
  "human_message",
  "agent_message",
  "workflow_progress",
  "hypothesis",
  "draft_update",
  "approval_decision",
  "published_update",
  "error"
];

export const KIND_LABELS = {
  human_message: "On-call",
  agent_message: "Agent",
  workflow_progress: "Workflow",
  hypothesis: "Hypothesis",
  draft_update: "Draft",
  approval_decision: "Decision",
  published_update: "Published",
  error: "Error"
};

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
  rejectButton: "reject-button"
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
  approvalPrompt: "approval-prompt"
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
  active: "data-active"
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
    error: null
  };
}

/** A connection-state transition. Not a server message, so not part of reduce(). */
export function setConnection(state, connection) {
  if (state.connection === connection) return state;
  return { ...state, connection };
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

/** The six-row progress list. Always six rows, in bound order, from frame one. */
export function renderWorkflowSteps(state) {
  const awaiting = isAwaitingApproval(state);
  return WORKFLOW_STEPS.map((step, i) => {
    const { status, detail } = state.steps[step];
    const isGate = step === "await-approval" && awaiting;
    return [
      `<li class="step" data-step="${escapeHtml(step)}" data-progress="${escapeHtml(status)}"`,
      isGate ? ' data-awaiting="true"' : "",
      ">",
      `<span class="step-index">${i + 1}</span>`,
      `<span class="step-body">`,
      `<span class="step-name">${escapeHtml(STEP_LABELS[step])}</span>`,
      detail ? `<span class="step-detail">${escapeHtml(detail)}</span>` : "",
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

/** The timeline, newest last, each row tagged with its bound event kind. */
export function renderTimeline(state) {
  if (state.timeline.length === 0) {
    return `<li class="empty">Nothing yet. The timeline fills as the agent works.</li>`;
  }
  return state.timeline
    .map((e) =>
      [
        `<li class="event" data-kind="${escapeHtml(e.kind)}">`,
        `<div class="event-head">`,
        `<span class="event-kind">${escapeHtml(KIND_LABELS[e.kind] || e.kind)}</span>`,
        `<time class="event-time">${escapeHtml(formatTime(e.createdAt))}</time>`,
        `</div>`,
        `<p class="event-body">${escapeHtml(e.body)}</p>`,
        `</li>`
      ].join("")
    )
    .join("");
}

/** The one-line prompt above the approve/reject controls. */
export function renderApprovalPrompt(state) {
  if (isAwaitingApproval(state)) {
    return "The draft update is ready. Approve it to publish, or reject it with a reason.";
  }
  const status = state.incident ? state.incident.status : null;
  if (status === "published") return "Published. Nothing left to decide.";
  if (status === "rejected") return "Rejected. The draft was not published.";
  if (status === "failed") return "This triage failed before it reached the approval gate.";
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
    errorBanner: el(IDS.errorBanner)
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

  return { getState: () => state, render };
}
