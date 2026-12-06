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
  getMemory,
  listEvents,
  openIncident,
  recallSimilar,
  rememberIncident,
  setSeverity,
  setStatus,
  setWorkflowId
} from "../memory/store.js";
import { extractKeywords } from "../shared/keywords.js";
import { ESCALATION_INTERVAL_MS, decideEscalation } from "../escalation/index.js";
import { workersAiEmbedder } from "../llm/embeddings.js";
import { resolveRecall, vectorizeRecall } from "../memory/semantic.js";
import { COMMANDER_INSTANCE_NAME, unavailableVerdict } from "../fleet/index.js";
import { getAgentByName } from "agents";
import { PROGRESS_STATUSES, SEVERITIES, WORKFLOW_STEPS, isIncidentStatus } from "../shared/types.js";
import type { Embedder, RecallHit, RecallIndex, Severity } from "../shared/types.js";
import type { CorrelationVerdict, FleetReport } from "../shared/types.js";
import type { IncidentCommander } from "../fleet/index.js";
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

/**
 * The scheduled callback's name, as `schedule()` wants it: the method is looked
 * up by string at run time, so renaming the method without changing this -- or
 * the reverse -- silently breaks every watch already stored in SQLite. Declared
 * once, and typed as a key of the class so a rename is a compile error.
 */
const ESCALATION_CALLBACK = "escalationTick" as keyof IncidentAgent;

/** Tool arguments, short enough to read in a timeline row. */
const summariseArgs = (args: Record<string, unknown>): string =>
  Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ")
    .slice(0, 120);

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

/**
 * The steps whose finished text earns a timeline card of its own, and the kind
 * each becomes.
 *
 * `hypothesis` and `draft_update` were in TIMELINE_EVENT_KINDS and labelled in
 * the console from the first commit, and nothing ever emitted them. The two
 * drafts existed only as the `detail` of a `workflow_progress` edge, which the
 * console routes to the step rail - a fixed-width column roughly 200px across.
 * A 1,500-character hypothesis rendered there is a ribbon taller than the
 * viewport, sitting beside a timeline that is 1,000px wide and empty, because
 * the one thing worth reading was never given to it. These two kinds are the
 * fix that was designed and not wired.
 *
 * Only `complete` edges promote, and only when they carry text: a `running`
 * edge has nothing to say yet and a `failed` one is already an `error` event.
 */
const PROMOTED_STEPS: Partial<Record<WorkflowStepName, TimelineEventKind>> = {
  "draft-hypothesis": "hypothesis",
  "draft-update": "draft_update"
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

    // The commander's first of two reports. Not awaited: correlation is useful,
    // never required, and the human is waiting on the triage.
    this.notifyCommander(row, extractKeywords(`${row.title} ${report}`));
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
    const resolution = await resolveRecall({
      embedder: this.embedder(),
      index: this.recallIndex(),
      report,
      excludeIncidentId: incidentId,
      limit,
      // The keyword scan is the floor, not a rival. It needs no network and no
      // remote binding, so recall still works when the daily Workers AI
      // allocation is spent - which on a free plan is an operating condition,
      // not a hypothetical.
      keywordRecall: (text, exclude, max) => recallSimilar(this.db, text, exclude, max)
    });

    if (resolution.error) {
      this.append(
        incidentId,
        "error",
        `Semantic recall unavailable, fell back to keyword recall: ${resolution.error}`,
        { code: "UPSTREAM_FAILED" }
      );
    }

    return resolution.hits.map((hit) => this.memoryForHit(hit));
  }

  /**
   * A recall hit as a full memory.
   *
   * A hit carries only what fits in vector metadata, so one belonging to this
   * room is read back from SQLite at full fidelity. Vectorize is a single index
   * for the whole deployment while a Durable Object's database is not, so a hit
   * can legitimately come from another room and have no row here; its keywords
   * are then derived from what the hit does carry, and createdAt is 0 - a
   * sentinel meaning "not this room's to know", never a fabricated timestamp.
   */
  private memoryForHit(hit: RecallHit): IncidentMemory {
    const local = getMemory(this.db, hit.incidentId);
    if (local) return local;
    return {
      incidentId: hit.incidentId,
      title: hit.title,
      severity: hit.severity,
      keywords: extractKeywords(`${hit.title} ${hit.resolution}`),
      resolution: hit.resolution,
      createdAt: 0
    };
  }

  /**
   * Apply an escalation the model asked for through the escalate_severity tool.
   *
   * Workflow-facing, not part of IncidentAgentRpc. It climbs the same ladder
   * the timer does and refuses to go down: a tool that could lower severity
   * would let a model talk an incident quieter, which is the one direction
   * nobody should be able to take without a person.
   */
  async applyToolEscalation(
    incidentId: string,
    to: Severity,
    reason: string
  ): Promise<{ ok: boolean; severity: Severity; detail: string }> {
    const incident = getIncident(this.db, incidentId);
    if (!incident) {
      return { ok: false, severity: "sev3", detail: `No incident ${incidentId}.` };
    }

    // SEVERITIES is ordered most-severe-first, so a lower index is louder.
    const current = SEVERITIES.indexOf(incident.severity);
    const target = SEVERITIES.indexOf(to);
    if (target === -1) {
      return { ok: false, severity: incident.severity, detail: `${to} is not a severity.` };
    }
    if (target >= current) {
      return {
        ok: false,
        severity: incident.severity,
        detail: `Already ${incident.severity}; escalation only raises severity.`
      };
    }

    setSeverity(this.db, incidentId, to, Date.now());
    this.append(incidentId, "approval_decision", `Escalated to ${to}: ${reason}`, {
      escalatedTo: to,
      bySystem: "tool"
    });
    this.publish({
      type: "status-changed",
      data: { incidentId, status: incident.status, severity: to }
    });
    return { ok: true, severity: to, detail: `Severity raised to ${to}.` };
  }

  /**
   * Record what the model chose to call while investigating.
   *
   * Workflow-facing. Written from the workflow rather than inferred here
   * because only the loop knows which calls actually ran; kept to one RPC for
   * the whole batch so a step retry replays one cached result, not N writes.
   */
  async recordToolCalls(
    incidentId: string,
    calls: readonly { name: string; arguments: Record<string, unknown>; result: string; ok: boolean }[]
  ): Promise<void> {
    for (const call of calls) {
      this.append(incidentId, "tool_call", `${call.name}(${summariseArgs(call.arguments)})`, {
        tool: call.name,
        // Flat, and `arguments` spelled in full: the console reads these keys
        // directly to render the call as name + key=value pairs + an outcome
        // pill. Nesting them under a sub-object would degrade that row to
        // plain text without failing anything.
        arguments: call.arguments,
        ok: call.ok,
        // Capped because a tool result is model-facing and can be long; the
        // row must not be able to set its own height.
        result: call.result.slice(0, 600)
      });
    }
  }

  /** Test seam, same discipline as model(): nothing else reaches env.AI. */
  protected embedder(): Embedder {
    return workersAiEmbedder(this.env.AI);
  }

  /** Test seam: Vectorize is remote-only, so no test may reach the real one. */
  protected recallIndex(): RecallIndex {
    return vectorizeRecall(this.env.VECTORIZE, { room: this.name });
  }

  /**
   * Tell the commander. Called twice per incident - on open and on a terminal
   * status - and deliberately never awaited by the triage.
   *
   * The commander is a correlation aid, not a dependency. Making a room's
   * triage wait on a second Durable Object would turn one agent's bad day into
   * every room's bad day, which is the opposite of what a supervisor is for, so
   * an unreachable commander is recorded as `unavailable` and the triage
   * carries on.
   */
  private async reportToCommander(incident: IncidentRow, keywords: string): Promise<void> {
    const report: FleetReport = {
      incidentId: incident.id,
      room: this.name,
      title: incident.title,
      severity: incident.severity,
      status: incident.status,
      keywords,
      openedAt: incident.createdAt
    };

    let verdict: CorrelationVerdict;
    let unreachable: string | undefined;
    try {
      const commander = await getAgentByName<Env, IncidentCommander>(
        this.env.IncidentCommander,
        COMMANDER_INSTANCE_NAME
      );
      verdict = await commander.reportIncident(report);
    } catch (cause) {
      // The commander writes its own wording for this outcome so the room does
      // not invent a fourth voice; the cause is appended, because "unreachable"
      // without a reason is not something anyone can act on.
      unreachable = cause instanceof Error ? cause.message : String(cause);
      verdict = unavailableVerdict();
    }

    if (unreachable) {
      this.append(incident.id, "error", `${verdict.note} (${unreachable})`, {
        code: "UPSTREAM_FAILED"
      });
      return;
    }

    // Only worth a timeline entry when it says something. "Nothing related" is
    // the normal case and would be noise during an incident.
    if (verdict.correlated || verdict.relatedIncidentIds.length > 0) {
      this.append(incident.id, "correlation", verdict.note, {
        parentId: verdict.parentId ?? null,
        relatedIncidentIds: verdict.relatedIncidentIds
      });
    }
  }

  /** Fire-and-forget wrapper: a reporting failure must never fail a triage. */
  private notifyCommander(incident: IncidentRow, keywords: string): void {
    void this.reportToCommander(incident, keywords).catch((cause: unknown) => {
      this.append(
        incident.id,
        "error",
        `Fleet report failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        { code: "UPSTREAM_FAILED" }
      );
    });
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

    // Give the two drafts a card in the timeline, where there is room to read
    // them. See PROMOTED_STEPS for why this is a fix and not a feature.
    //
    // Guarded on the kind already being present, because a resumed Workflow
    // instance replays its cached steps and re-reports every edge it already
    // reported. That is ordinary Workflows behaviour, not a fault, and an
    // unguarded append would post the hypothesis twice for one triage.
    const promoted = PROMOTED_STEPS[step];
    if (promoted && status === "complete" && detail && !this.hasEvent(incidentId, promoted)) {
      this.append(incidentId, promoted, detail, { step, workflowId });
    }

    if (step === "await-approval" && status === "running") {
      this.changeStatus(incidentId, "awaiting_approval");
    }
  }

  /**
   * Has this incident already got an event of this kind?
   *
   * Raw SQL rather than filtering `listEvents`, because this runs on every
   * progress edge and a replayed instance reports a dozen of them in one
   * burst; reading the whole timeline each time to answer a yes/no would make
   * the guard cost more than the thing it guards.
   */
  private hasEvent(incidentId: string, kind: TimelineEventKind): boolean {
    const [row] = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM incident_events
      WHERE incident_id = ${incidentId} AND kind = ${kind}`;
    return (row?.n ?? 0) > 0;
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

    // The approval gate is the only state that waits on a person, so it is the
    // only one worth watching. Doing it here rather than at each call site
    // means no future status change can forget to disarm the watch.
    // A terminal status is the commander's second and last report: it is how an
    // incident leaves the open set that correlation is drawn over.
    if (TERMINAL_STATUSES.includes(status)) {
      const incident = getIncident(this.db, incidentId);
      if (incident) {
        this.notifyCommander(incident, getMemory(this.db, incidentId)?.keywords ?? "");
      }
    }

    const watch =
      status === "awaiting_approval"
        ? this.armEscalationWatch(incidentId)
        : this.disarmEscalationWatch(incidentId);

    // Deliberately not awaited: every caller of changeStatus is synchronous and
    // a schedule write must not sit in front of a broadcast. A failure is
    // recorded rather than thrown - a broken timer must not fail an incident a
    // human can still answer by hand.
    void watch.catch((cause: unknown) => {
      this.append(
        incidentId,
        "error",
        `Escalation watch failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        { code: "UPSTREAM_FAILED" }
      );
    });
  }

  // -------------------------------------------------------------------------
  // The escalation watch
  //
  // A human gate that nobody answers is its own outage, so an incident left in
  // `awaiting_approval` climbs the severity ladder on a timer. The policy lives
  // in src/escalation as pure functions; everything here is the effects it asks
  // for. Schedules are stored in the Agent's SQLite and survive eviction, so a
  // watch outlives the Durable Object going idle.
  // -------------------------------------------------------------------------

  /** Start watching. `entered_at` is written once and never moved. */
  private async armEscalationWatch(incidentId: string): Promise<void> {
    const [existing] = this.db<{ entered_at: number }>`
      SELECT entered_at FROM incident_watches WHERE incident_id = ${incidentId}`;
    // Already watching. Re-arming would reset the clock and forgive the wait,
    // which is how an incident sits unanswered forever while looking watched.
    if (existing) return;

    const now = Date.now();
    const schedule = await this.schedule(
      Math.ceil(ESCALATION_INTERVAL_MS / 1000),
      ESCALATION_CALLBACK,
      { incidentId }
    );
    this.db`
      INSERT INTO incident_watches (incident_id, entered_at, escalations, schedule_id)
      VALUES (${incidentId}, ${now}, 0, ${schedule.id})
      ON CONFLICT (incident_id) DO UPDATE SET schedule_id = excluded.schedule_id`;
  }

  /** Stop watching, and cancel the pending tick rather than let it fire and no-op. */
  private async disarmEscalationWatch(incidentId: string): Promise<void> {
    const [row] = this.db<{ schedule_id: string | null }>`
      SELECT schedule_id FROM incident_watches WHERE incident_id = ${incidentId}`;
    if (!row) return;
    this.db`DELETE FROM incident_watches WHERE incident_id = ${incidentId}`;
    if (row.schedule_id) await this.cancelSchedule(row.schedule_id);
  }

  /**
   * One tick of the watch. Named as a string by `schedule()`, so renaming this
   * method silently breaks every schedule already stored in SQLite.
   */
  private async escalationTick(payload: { incidentId: string }): Promise<void> {
    const { incidentId } = payload;
    const [watch] = this.db<{ entered_at: number; escalations: number }>`
      SELECT entered_at, escalations FROM incident_watches
      WHERE incident_id = ${incidentId}`;
    // Disarmed while this tick was in flight - a human answered in time.
    if (!watch) return;

    const incident = getIncident(this.db, incidentId);
    if (!incident) {
      await this.disarmEscalationWatch(incidentId);
      return;
    }

    const decision = decideEscalation({
      status: incident.status,
      severity: incident.severity,
      // Measured from entry, never from the last escalation, so a tick delayed
      // by eviction still sees the whole debt.
      elapsedMs: Date.now() - watch.entered_at,
      escalations: watch.escalations
    });

    if (decision.action === "stop") {
      await this.disarmEscalationWatch(incidentId);
      return;
    }

    if (decision.action === "wait") {
      // Round up: a timer firing a few milliseconds early reads as `wait`
      // again and would push the escalation out by a whole interval.
      await this.rearmEscalationWatch(incidentId, Math.ceil(decision.checkAgainInMs / 1000));
      return;
    }

    setSeverity(this.db, incidentId, decision.nextSeverity, Date.now());
    this.db`UPDATE incident_watches SET escalations = ${decision.escalationNumber}
            WHERE incident_id = ${incidentId}`;
    this.append(incidentId, "approval_decision", decision.reason, {
      escalatedTo: decision.nextSeverity,
      escalationNumber: decision.escalationNumber,
      automated: true
    });
    // Status has not moved - it is still waiting on the same human - but the
    // number they read first has.
    this.publish({
      type: "status-changed",
      data: { incidentId, status: incident.status, severity: decision.nextSeverity }
    });
    await this.rearmEscalationWatch(incidentId, Math.ceil(ESCALATION_INTERVAL_MS / 1000));
  }

  private async rearmEscalationWatch(incidentId: string, delaySeconds: number): Promise<void> {
    const schedule = await this.schedule(
      Math.max(1, delaySeconds),
      ESCALATION_CALLBACK,
      { incidentId }
    );
    this.db`UPDATE incident_watches SET schedule_id = ${schedule.id}
            WHERE incident_id = ${incidentId}`;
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
