/**
 * IncidentAgent - the Durable Object that owns an incident room.
 *
 * One instance per chat room, not per incident: a Durable Object's SQLite is
 * per instance, so past incidents have to live in the same database as the
 * current one for recall to find them. A room therefore holds many incidents
 * and the memory they share.
 *
 * The agent's job is deliberately narrow. It takes chat over a WebSocket and
 * over the JSON API, mints the incident id, opens the incident, starts the
 * triage workflow, relays what the workflow reports to every connected client,
 * and applies the human approve or reject decision. Its one piece of inference
 * is the classification at open, which it reaches through the TriageModel seam
 * and never through env.AI; everything else the model does happens in a
 * workflow step.
 *
 * Two things in here are load-bearing and easy to get wrong:
 *
 *   1. The workflow cannot touch this database. It has no `sql` tag and every
 *      memory export takes one, so its only route back into the incident
 *      record is the three callbacks below - onWorkflowProgress,
 *      onWorkflowComplete, onWorkflowError - which is why incident status is
 *      written here and nowhere else. Reads are the mirror image: the one
 *      public method beyond IncidentAgentRpc exists so the `recall-similar`
 *      step can ask this agent what the room remembers.
 *   2. No `setState()`. The bound server-to-client frame set is exactly five
 *      types; calling setState would put a sixth (the SDK's own
 *      `cf_agent_state`) on the wire for a UI reducer that is exhaustive over
 *      those five. Everything durable lives in SQLite instead.
 */
import { Agent } from "agents";
import type { Connection, ConnectionContext, WSMessage } from "agents";
import { MAX_TITLE_LENGTH, classifyIncident, workersAiModel } from "../llm/index.js";
import type { IncidentClassification, TriageModel } from "../llm/index.js";
import {
  appendEvent,
  createTables,
  getIncident,
  listEvents,
  openIncident,
  recallSimilar,
  rememberIncident,
  setStatus,
  setWorkflowId
} from "../memory/store.js";
import { extractKeywords } from "../shared/keywords.js";
import { PROGRESS_STATUSES, WORKFLOW_STEPS, isIncidentStatus } from "../shared/types.js";
import type {
  DecisionResult,
  ErrorCode,
  IncidentAgentRpc,
  IncidentMemory,
  IncidentRow,
  IncidentStatus,
  IncidentView,
  ProgressStatus,
  ServerMessage,
  SqlTag,
  TimelineEvent,
  TimelineEventKind,
  TriageProgress,
  TriageWorkflowParams,
  WorkflowStepName
} from "../shared/types.js";

/**
 * The Workflow binding, as a string, because that is what runWorkflow() takes.
 * The SDK injects the callback routing and auto-detects the agent binding from
 * the class name, which is why no agentBinding option appears below.
 */
const TRIAGE_WORKFLOW = "TRIAGE_WORKFLOW";

/** An incident in one of these statuses is still the room's live incident. */
const ACTIVE_STATUSES: readonly IncidentStatus[] = [
  "new",
  "triaging",
  "awaiting_approval"
];

/**
 * Once an incident reaches one of these, nothing the runtime reports later may
 * relabel it. `rejectWorkflow()` makes the workflow throw where it is paused,
 * so onWorkflowError fires on the ordinary rejection path; without this guard
 * it would overwrite the human's `rejected` with `failed`.
 */
const TERMINAL_STATUSES: readonly IncidentStatus[] = [
  "published",
  "rejected",
  "failed"
];

/**
 * How long the fallback title may be. Borrowed from the llm unit so a title
 * written by the model and one taken from the report are bounded the same way.
 */
const TITLE_MAX_CHARS = MAX_TITLE_LENGTH;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * `inc_` + base36 epoch milliseconds + `_` + 4 lowercase hex characters.
 *
 * Minted here and nowhere else in the app. Base36 of an epoch millisecond is
 * eight characters and stays eight for the next three thousand years, so ids
 * sort lexicographically by creation time; the hex tail is what keeps two
 * incidents opened in the same millisecond apart.
 */
const mintIncidentId = (now: number): string => {
  const tail = new Uint8Array(2);
  crypto.getRandomValues(tail);
  const hex = Array.from(tail, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `inc_${now.toString(36)}_${hex}`;
};

/**
 * The fallback title, used only when classification failed: the report's first
 * non-empty line. The human's own words rather than invented prose, because
 * the bound failure-handling convention forbids substituting placeholder text
 * for a model call that did not succeed.
 */
const titleFrom = (report: string): string => {
  const line =
    report
      .split("\n")
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length > 0) ?? "Untitled incident";
  return line.length > TITLE_MAX_CHARS
    ? `${line.slice(0, TITLE_MAX_CHARS - 1)}…`
    : line;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A trimmed non-empty string at `key`, or undefined. Empty counts as absent. */
const readString = (source: unknown, key: string): string | undefined => {
  if (!isRecord(source)) return undefined;
  const value = source[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const isStep = (value: unknown): value is WorkflowStepName =>
  typeof value === "string" && (WORKFLOW_STEPS as readonly string[]).includes(value);

const isProgressStatus = (value: unknown): value is ProgressStatus =>
  typeof value === "string" && (PROGRESS_STATUSES as readonly string[]).includes(value);

/**
 * Narrow a workflow callback payload to the bound progress shape.
 *
 * `onWorkflowProgress` is typed `unknown` by the SDK because any workflow may
 * report anything. A payload that is not the bound shape is a bug in the
 * workflow, not something to put on the wire for a UI that draws a fixed
 * six-row step list, so it is dropped rather than forwarded.
 */
const asTriageProgress = (value: unknown): TriageProgress | undefined => {
  if (!isRecord(value)) return undefined;
  if (!isStep(value.step) || !isProgressStatus(value.status)) return undefined;
  const detail = typeof value.detail === "string" ? value.detail : undefined;
  return { step: value.step, status: value.status, detail };
};

/** The two-key envelope, before its `type` has been checked against the set. */
type UnknownFrame = { type: string; data: Record<string, unknown> };

const asFrame = (value: unknown): UnknownFrame | undefined => {
  if (!isRecord(value)) return undefined;
  if (typeof value.type !== "string") return undefined;
  if (!isRecord(value.data)) return undefined;
  return { type: value.type, data: value.data };
};

// ---------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------

/**
 * `implements IncidentAgentRpc` is not decoration: it is what makes the
 * typechecker, rather than a reviewer, the thing that keeps these three
 * methods in step with what src/index.ts calls over the stub.
 */
export class IncidentAgent extends Agent<Env> implements IncidentAgentRpc {
  /**
   * `this.sql` is a prototype method that reads `this.ctx`, so handing the bare
   * reference to the memory layer would call it with no receiver. Bound once
   * here rather than at twenty call sites.
   */
  private readonly db: SqlTag = this.sql.bind(this) as SqlTag;

  /** Tail of the serialised open queue; see openIncidentFromText. */
  private opens: Promise<unknown> = Promise.resolve();

  /** The incident tables. Idempotent, and the SDK owns its own `cf_agents_*`. */
  override onStart(): void {
    createTables(this.db);
  }

  // -------------------------------------------------------------------------
  // The three bound RPC methods
  // -------------------------------------------------------------------------

  /**
   * Open an incident from an on-call human's report, or append to the one this
   * room already has open.
   *
   * A room that opened an incident per chat line would start a triage workflow
   * per line and leave the approve frame with no single incident to land on, so
   * a report that arrives while an incident is still live becomes a
   * `human_message` on that incident instead.
   *
   * Serialised, because the work below awaits a model call between deciding
   * that the room is free and inserting the row, and a Durable Object delivers
   * other events during an await. Two on-call humans typing at once would
   * otherwise both see an empty room and open two incidents, with two triage
   * workflows, for one outage. An in-memory chain is enough: the gap it has to
   * cover is one awaited stretch inside a single instance.
   */
  async openIncidentFromText(text: string): Promise<{ incidentId: string }> {
    const report = text.trim();
    const next = this.opens.then(
      () => this.openOrAppend(report),
      () => this.openOrAppend(report)
    );
    // The chain itself must never reject, or one failed open would be inherited
    // by every report after it.
    this.opens = next.catch(() => undefined);
    return next;
  }

  private async openOrAppend(report: string): Promise<{ incidentId: string }> {
    const active = this.activeIncident();
    if (active) {
      this.append(active.id, "human_message", report);
      return { incidentId: active.id };
    }

    const now = Date.now();
    const incidentId = mintIncidentId(now);

    // Classify before the insert, because title and severity are NOT NULL and
    // the incident-opened frame carries both: there is no bound way to correct
    // them afterwards, so a provisional severity would be a permanent one.
    // classifyIncident maps to none of the six workflow steps, which is why
    // this one inference lives in the agent rather than in a step.
    let classified: IncidentClassification | undefined;
    let classifyFailure: string | undefined;
    try {
      classified = await classifyIncident(this.model(), report);
    } catch (cause) {
      classifyFailure = cause instanceof Error ? cause.message : String(cause);
    }

    const row: IncidentRow = {
      id: incidentId,
      title: classified?.title ?? titleFrom(report),
      severity: classified?.severity ?? "sev3",
      status: "new",
      summary: null,
      createdAt: now,
      updatedAt: now,
      workflowId: null
    };
    openIncident(this.db, row);

    this.publish({
      type: "incident-opened",
      data: {
        incidentId,
        title: row.title,
        severity: row.severity,
        status: row.status,
        createdAt: now
      }
    });
    this.append(incidentId, "human_message", report);
    if (classifyFailure) {
      // Recorded, not swallowed: an incident sitting at sev3 because the model
      // was unreachable has to be distinguishable from one a model called sev3.
      this.append(
        incidentId,
        "error",
        `Classification failed, so this incident opened at sev3: ${classifyFailure}`,
        { code: "UPSTREAM_FAILED" }
      );
    }

    await this.beginTriage(incidentId, report);
    return { incidentId };
  }

  /** The incident and its whole timeline, or null for an id this room never had. */
  async getIncidentView(incidentId: string): Promise<IncidentView | null> {
    const incident = getIncident(this.db, incidentId);
    if (!incident) return null;
    return { incident, events: listEvents(this.db, incidentId) };
  }

  /**
   * Apply a human decision and resume the paused workflow.
   *
   * Returns a result union rather than throwing: `instanceof` does not survive
   * a Durable Object RPC boundary, so an entry point that caught a custom error
   * class would be matching on a message string to choose a status code.
   */
  async submitDecision(
    incidentId: string,
    approved: boolean,
    reason?: string
  ): Promise<DecisionResult> {
    const incident = getIncident(this.db, incidentId);
    if (!incident) {
      return { ok: false, code: "NOT_FOUND", message: `No incident ${incidentId}.` };
    }
    if (incident.status !== "awaiting_approval") {
      return {
        ok: false,
        code: "CONFLICT",
        message: `Incident ${incidentId} is ${incident.status}, not awaiting_approval.`
      };
    }
    if (!incident.workflowId) {
      return {
        ok: false,
        code: "CONFLICT",
        message: `Incident ${incidentId} has no triage workflow to resume.`
      };
    }

    const trimmed = reason?.trim() || undefined;

    // Resume first, record second. If the workflow is gone the only thing
    // written is the failure, rather than an approval the workflow never saw.
    try {
      if (approved) {
        await this.approveWorkflow(incident.workflowId, { reason: trimmed });
      } else {
        await this.rejectWorkflow(incident.workflowId, { reason: trimmed });
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.append(incidentId, "error", `Could not resume the triage workflow: ${message}`, {
        code: "UPSTREAM_FAILED",
        workflowId: incident.workflowId
      });
      this.changeStatus(incidentId, "failed");
      this.publish({
        type: "error",
        data: { code: "UPSTREAM_FAILED", message: "The triage workflow could not be resumed." }
      });
      // CONFLICT is the honest code the bound union can carry: the decision is
      // well formed, the incident just is no longer in a state that can take
      // it. UPSTREAM_FAILED reaches the operator on the error frame above.
      return {
        ok: false,
        code: "CONFLICT",
        message: `The triage workflow for ${incidentId} could not be resumed.`
      };
    }

    this.append(
      incidentId,
      "approval_decision",
      trimmed ?? (approved ? "Approved." : "Rejected."),
      { approved, reason: trimmed ?? null, workflowId: incident.workflowId }
    );
    // Approving hands control back to the publish step, so the incident is
    // being worked on again; rejecting is terminal and human-caused.
    this.changeStatus(incidentId, approved ? "triaging" : "rejected");
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // The recall RPC the workflow calls
  // -------------------------------------------------------------------------

  /**
   * What this room remembers that resembles the incident being triaged.
   *
   * This is the one public method beyond IncidentAgentRpc, and it exists
   * because recall cannot be done anywhere else: `recall-similar` is a bound
   * workflow step, the memory reads all take a `sql` tag as their first
   * argument, and a Workflow has no `sql` tag. The agent owns the database, so
   * the agent serves the read. src/index.ts never calls this.
   *
   * The raw report goes to `recallSimilar` unprocessed on purpose. How a report
   * becomes the lowercase space-separated form `incident_memories.keywords` is
   * matched against is an open subject owned by the memory unit, and
   * `recallSimilar` already runs a string through that unit's tokeniser;
   * extracting here would settle the subject from the wrong unit.
   */
  async recallSimilarForTriage(
    incidentId: string,
    report: string,
    limit: number
  ): Promise<IncidentMemory[]> {
    // The incident being triaged is excluded, or every triage would recall
    // itself as its own closest precedent.
    return recallSimilar(this.db, report, incidentId, limit);
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  /**
   * Bring a newly connected client up to date on the room's latest incident.
   *
   * Replay uses the same frames the live path uses - stored progress rows go
   * back out as `workflow-progress`, not as `timeline-event` - so a client that
   * reloads the page sees the identical frame sequence to one that was
   * connected throughout, and the UI reducer needs no replay branch.
   */
  override async onConnect(
    connection: Connection,
    _context: ConnectionContext
  ): Promise<void> {
    const incident = this.latestIncident();
    if (!incident) return;

    this.send(connection, {
      type: "incident-opened",
      data: {
        incidentId: incident.id,
        title: incident.title,
        severity: incident.severity,
        // The current status, not `new`: this is the one frame a late client
        // has to learn from whether the approve control belongs on screen.
        status: incident.status,
        createdAt: incident.createdAt
      }
    });

    for (const event of listEvents(this.db, incident.id)) {
      const frame = this.frameForStoredEvent(incident.id, event);
      if (frame) this.send(connection, frame);
    }
  }

  /**
   * The client-to-server frame set is exactly three types. Anything else is
   * answered with a BAD_REQUEST error frame and not acted on, because an
   * unhandled WebSocket frame otherwise fails silently.
   */
  override async onMessage(connection: Connection, message: WSMessage): Promise<void> {
    if (typeof message !== "string") {
      return this.fail(connection, "BAD_REQUEST", "Frames must be JSON text.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return this.fail(connection, "BAD_REQUEST", "Frames must be JSON text.");
    }

    const frame = asFrame(parsed);
    if (!frame) {
      return this.fail(
        connection,
        "BAD_REQUEST",
        'Every frame is {"type": "...", "data": {...}}.'
      );
    }

    // The SDK filters its own state-sync and RPC frames before onMessage. One
    // still arriving under this prefix belongs to a framework feature this
    // agent does not use, so it is ignored rather than reported as the client's
    // mistake.
    if (frame.type.startsWith("cf_agent_")) return;

    switch (frame.type) {
      case "human-message": {
        const text = readString(frame.data, "text");
        if (!text) {
          return this.fail(connection, "BAD_REQUEST", "human-message needs a non-empty text.");
        }
        await this.openIncidentFromText(text);
        return;
      }

      case "approve":
      case "reject": {
        const approved = frame.type === "approve";
        const reason = readString(frame.data, "reason");
        if (!approved && !reason) {
          return this.fail(connection, "BAD_REQUEST", "reject needs a reason.");
        }
        // The frame carries the incident id; falling back to the incident that
        // is actually awaiting approval keeps a client that omits it working,
        // since a room has at most one incident in that state at a time.
        const incidentId = readString(frame.data, "incidentId") ?? this.awaitingIncidentId();
        if (!incidentId) {
          return this.fail(connection, "NOT_FOUND", "No incident is awaiting approval.");
        }
        const result = await this.submitDecision(incidentId, approved, reason);
        if (!result.ok) this.fail(connection, result.code, result.message);
        return;
      }

      default:
        return this.fail(connection, "BAD_REQUEST", `Unknown frame type "${frame.type}".`);
    }
  }

  // -------------------------------------------------------------------------
  // Workflow callbacks
  // -------------------------------------------------------------------------

  /**
   * Re-broadcast a step edge, and move the incident into `awaiting_approval`.
   *
   * That status change is here rather than in the workflow because the workflow
   * cannot write this database. Seeing `await-approval` report `running` is the
   * one signal that the workflow has paused, and without it submitDecision
   * could only ever answer 409.
   *
   * The edge is stored as a `workflow_progress` event but broadcast only as
   * `workflow-progress`. Sending a `timeline-event` for the same edge as well
   * would make the UI render every step twice.
   */
  override async onWorkflowProgress(
    _workflowName: string,
    workflowId: string,
    progress: unknown
  ): Promise<void> {
    const edge = asTriageProgress(progress);
    if (!edge) return;

    const incidentId = this.incidentIdForWorkflow(workflowId);
    if (!incidentId) return;

    const { step, status, detail } = edge;
    appendEvent(this.db, {
      incidentId,
      kind: "workflow_progress",
      body: detail ?? `${step} ${status}`,
      meta: { step, status, detail: detail ?? null, workflowId },
      createdAt: Date.now()
    });
    this.publish({
      type: "workflow-progress",
      // `detail` is undefined when the step reported none, and JSON.stringify
      // drops it, so the frame still has exactly the bound keys.
      data: { incidentId, workflowId, step, status, detail }
    });

    if (step === "await-approval" && status === "running") {
      this.changeStatus(incidentId, "awaiting_approval");
    }
  }

  /**
   * The triage ran to the end. The workflow has no way to write the incident
   * itself, so whatever it published arrives here in `result`.
   *
   * `result` is typed `unknown` by the SDK and its shape is not a bound
   * decision, so it is read defensively: a published update and a final status
   * are taken if they are there, and `published` is assumed if they are not.
   */
  override async onWorkflowComplete(
    _workflowName: string,
    workflowId: string,
    result?: unknown
  ): Promise<void> {
    const incident = this.incidentForWorkflow(workflowId);
    if (!incident || TERMINAL_STATUSES.includes(incident.status)) return;

    const update = readString(result, "update") ?? readString(result, "summary");
    if (update) {
      this.append(incident.id, "published_update", update, { workflowId });
    }

    const reported = isRecord(result) ? result.status : undefined;
    const finalStatus = isIncidentStatus(reported) ? reported : "published";
    this.changeStatus(incident.id, finalStatus);

    // The incident only becomes memory once it actually published. A rejected
    // or failed triage has nothing worth recalling, and remembering it would
    // put an unreviewed hypothesis in front of the next incident as though a
    // human had signed it off.
    if (finalStatus === "published") this.remember(incident, update);
  }

  /**
   * Turn a published incident into a row the next triage can find.
   *
   * This is the write half of the memory component and the only place it
   * happens. Without it `recall-similar` runs on every triage and always finds
   * nothing, which looks exactly like working recall.
   *
   * Keywords come from the title and the operator's own words rather than from
   * the published update, because the next incident will be reported in the
   * same vocabulary as this one was - "checkout is throwing 502s" - not in the
   * language of a customer-facing status page.
   *
   * Safe to run twice: `rememberIncident` upserts on the incident id, which
   * matters because a Workflow completion callback can be replayed.
   */
  private remember(incident: IncidentRow, update: string | undefined): void {
    const report =
      listEvents(this.db, incident.id).find((e) => e.kind === "human_message")?.body ?? "";
    const keywords = extractKeywords(`${incident.title} ${report}`);

    // A memory with no keywords can never be recalled, so it is a dead row
    // that makes the table look populated. Better to record that it happened.
    if (keywords === "") {
      this.append(incident.id, "error", "Recall memory not stored: no distinctive keywords.", {
        code: "UPSTREAM_FAILED"
      });
      return;
    }

    rememberIncident(this.db, {
      incidentId: incident.id,
      title: incident.title,
      severity: incident.severity,
      keywords,
      resolution: update ?? "Published with no recorded update.",
      createdAt: Date.now()
    });
  }

  /**
   * A step failed, or the workflow threw where it was paused.
   *
   * `rejectWorkflow()` deliberately throws inside the workflow, so this fires
   * on the ordinary rejection path too - which is exactly why it refuses to
   * relabel an incident that already reached a terminal status.
   */
  override async onWorkflowError(
    _workflowName: string,
    workflowId: string,
    error: string
  ): Promise<void> {
    const incident = this.incidentForWorkflow(workflowId);
    if (!incident || TERMINAL_STATUSES.includes(incident.status)) return;

    this.append(incident.id, "error", error, { code: "UPSTREAM_FAILED", workflowId });
    this.changeStatus(incident.id, "failed");
    this.publish({ type: "error", data: { code: "UPSTREAM_FAILED", message: error } });
  }

  // -------------------------------------------------------------------------
  // Seams and internals
  // -------------------------------------------------------------------------

  /**
   * The model this agent classifies with, and the unit's other test seam.
   *
   * `protected` and doing one thing so that a test holding the live instance
   * through `runInDurableObject` can replace it with `scriptedModel([...])`.
   * The suite has to pass with no Cloudflare account and `env.AI` is a remote
   * binding with the proxy switched off, so no test may let this default run.
   */
  protected model(): TriageModel {
    return workersAiModel(this.env.AI);
  }

  /**
   * Start the triage workflow and return its instance id.
   *
   * The unit's other seam, replaced the same way as `model()`: a test swaps in
   * a function returning a fixed id and then drives the callbacks by hand, so
   * the agent's relaying is tested without a real Workflow instance. A test
   * cannot subclass IncidentAgent instead - a subclass would need its own
   * Durable Object binding in wrangler.jsonc.
   *
   * The `incidentId` metadata is what lets a progress callback find its
   * incident without a query, and makes the room's workflows findable with
   * getWorkflows({ metadata: { incidentId } }).
   */
  protected startTriage(params: TriageWorkflowParams): Promise<string> {
    return this.runWorkflow<TriageWorkflowParams>(TRIAGE_WORKFLOW, params, {
      metadata: { incidentId: params.incidentId }
    });
  }

  /**
   * An incident whose workflow will not start is still a recorded incident:
   * POST /api/incidents has to answer 201 with its id rather than 500, so the
   * failure lands on the timeline and the incident goes to `failed`.
   */
  private async beginTriage(incidentId: string, report: string): Promise<void> {
    try {
      const workflowId = await this.startTriage({ incidentId, report, room: this.name });
      setWorkflowId(this.db, incidentId, workflowId);
      this.changeStatus(incidentId, "triaging");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.append(incidentId, "error", `Could not start the triage workflow: ${message}`, {
        code: "UPSTREAM_FAILED"
      });
      this.changeStatus(incidentId, "failed");
      this.publish({
        type: "error",
        data: { code: "UPSTREAM_FAILED", message: "The triage workflow could not be started." }
      });
    }
  }

  /**
   * Append an event and broadcast it as a `timeline-event`.
   *
   * appendEvent returns the row with the id SQLite assigned, which is the id
   * the frame has to carry: the UI keys timeline rows off it, so broadcasting
   * a locally-built object instead would give every client an event the next
   * append could collide with.
   */
  private append(
    incidentId: string,
    kind: TimelineEventKind,
    body: string,
    meta?: Record<string, unknown>
  ): TimelineEvent {
    const event = appendEvent(this.db, {
      incidentId,
      kind,
      body,
      meta: meta ?? null,
      createdAt: Date.now()
    });
    this.publish({ type: "timeline-event", data: { incidentId, event } });
    return event;
  }

  private changeStatus(incidentId: string, status: IncidentStatus): void {
    setStatus(this.db, incidentId, status, Date.now());
    this.publish({ type: "status-changed", data: { incidentId, status } });
  }

  /** The frame a stored event is replayed as, or undefined to skip it. */
  private frameForStoredEvent(
    incidentId: string,
    event: TimelineEvent
  ): ServerMessage | undefined {
    if (event.kind !== "workflow_progress") {
      return { type: "timeline-event", data: { incidentId, event } };
    }
    const edge = asTriageProgress(event.meta);
    const workflowId = readString(event.meta, "workflowId");
    if (!edge || !workflowId) return undefined;
    return {
      type: "workflow-progress",
      data: { incidentId, workflowId, step: edge.step, status: edge.status, detail: edge.detail }
    };
  }

  /**
   * The room's most recent incident.
   *
   * The id comes from SQL because the memory layer's reads are all by id and
   * there is no "latest" among them; the row itself still comes back through
   * the bound read, so only the ordering lives here.
   */
  private latestIncident(): IncidentRow | undefined {
    const [latest] = this.sql<{ id: string }>`
      SELECT id FROM incidents ORDER BY created_at DESC, id DESC LIMIT 1`;
    return latest ? getIncident(this.db, latest.id) : undefined;
  }

  /**
   * The incident this room is working on, if any.
   *
   * Checking only the latest row is sound because a new incident opens only
   * when none is active, so the room never holds two at once.
   */
  private activeIncident(): IncidentRow | undefined {
    const latest = this.latestIncident();
    return latest && ACTIVE_STATUSES.includes(latest.status) ? latest : undefined;
  }

  private awaitingIncidentId(): string | undefined {
    const active = this.activeIncident();
    return active?.status === "awaiting_approval" ? active.id : undefined;
  }

  /**
   * Which incident a workflow callback belongs to.
   *
   * The metadata written at runWorkflow() answers this without a query, but a
   * workflow record can be pruned, so the join column is the backstop.
   */
  private incidentIdForWorkflow(workflowId: string): string | undefined {
    const tracked = this.getWorkflow(workflowId);
    const fromMetadata = tracked?.metadata?.incidentId;
    if (typeof fromMetadata === "string") return fromMetadata;

    const [row] = this.sql<{ id: string }>`
      SELECT id FROM incidents WHERE workflow_id = ${workflowId} LIMIT 1`;
    return row?.id;
  }

  private incidentForWorkflow(workflowId: string): IncidentRow | undefined {
    const incidentId = this.incidentIdForWorkflow(workflowId);
    return incidentId ? getIncident(this.db, incidentId) : undefined;
  }

  /** Room-wide: everything a status or timeline change means for every client. */
  private publish(message: ServerMessage): void {
    this.broadcast(JSON.stringify(message));
  }

  /** One client: a reply to something that client sent, or its replay. */
  private send(connection: Connection, message: ServerMessage): void {
    connection.send(JSON.stringify(message));
  }

  private fail(connection: Connection, code: ErrorCode, message: string): void {
    this.send(connection, { type: "error", data: { code, message } });
  }
}
