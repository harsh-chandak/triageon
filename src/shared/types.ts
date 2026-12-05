/**
 * Shared declarations for triageon.
 *
 * Every type here is the written form of a decision bound at PM layer before
 * any unit was written (see concord/contract.json and DESIGN.md). Units import
 * from this file; they do not redeclare these shapes. If a change here is
 * needed, the decision changes first.
 */

// ---------------------------------------------------------------------------
// Storage access
// ---------------------------------------------------------------------------

/**
 * The Agent's `this.sql` tagged template, as the memory layer receives it.
 *
 * Passing the tag in rather than subclassing is what lets src/memory be tested
 * without booting a Durable Object.
 */
export type SqlTag = <T = Record<string, string | number | boolean | null>>(
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => T[];

// ---------------------------------------------------------------------------
// Closed sets
// ---------------------------------------------------------------------------

export const SEVERITIES = ["sev1", "sev2", "sev3"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const INCIDENT_STATUSES = [
  "new",
  "triaging",
  "awaiting_approval",
  "published",
  "rejected",
  "failed"
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const TIMELINE_EVENT_KINDS = [
  "human_message",
  "agent_message",
  "workflow_progress",
  // What the model chose to call while investigating, and what came back.
  "tool_call",
  "hypothesis",
  "draft_update",
  "approval_decision",
  "published_update",
  // This incident was tied to one in another room by the commander.
  "correlation",
  "error"
] as const;
export type TimelineEventKind = (typeof TIMELINE_EVENT_KINDS)[number];

/**
 * Step names are durable identity in Cloudflare Workflows: renaming one changes
 * which cached result a retry picks up. The order here is the order they run.
 */
export const WORKFLOW_STEPS = [
  "collect-signals",
  "recall-similar",
  "draft-hypothesis",
  "draft-update",
  "await-approval",
  "publish"
] as const;
export type WorkflowStepName = (typeof WORKFLOW_STEPS)[number];

export const PROGRESS_STATUSES = ["running", "complete", "failed"] as const;
export type ProgressStatus = (typeof PROGRESS_STATUSES)[number];

export const isSeverity = (v: unknown): v is Severity =>
  typeof v === "string" && (SEVERITIES as readonly string[]).includes(v);

export const isIncidentStatus = (v: unknown): v is IncidentStatus =>
  typeof v === "string" && (INCIDENT_STATUSES as readonly string[]).includes(v);

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** A row of `incidents`. Timestamps are epoch milliseconds. */
export type IncidentRow = {
  id: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  summary: string | null;
  createdAt: number;
  updatedAt: number;
  workflowId: string | null;
};

/** A row of `incident_events`. `meta` is already JSON-parsed. */
export type TimelineEvent = {
  id: number;
  incidentId: string;
  kind: TimelineEventKind;
  body: string;
  meta: Record<string, unknown> | null;
  createdAt: number;
};

/**
 * A row of `incident_memories` - what the agent remembers about a resolved
 * incident. Deliberately a separate table from `incidents` so recall survives
 * an incident row being pruned.
 */
export type IncidentMemory = {
  incidentId: string;
  title: string;
  severity: Severity;
  /** Lowercase, space-separated, matched with LIKE. */
  keywords: string;
  resolution: string;
  createdAt: number;
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const ERROR_CODES = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UPSTREAM_FAILED: 502
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

/** The only non-2xx body shape in this app. */
export type ApiErrorBody = { error: { code: ErrorCode; message: string } };

export const errorBody = (code: ErrorCode, message: string): ApiErrorBody => ({
  error: { code, message }
});

export const jsonError = (code: ErrorCode, message: string): Response =>
  Response.json(errorBody(code, message), { status: ERROR_CODES[code] });

/**
 * The result of a human decision reaching the agent.
 *
 * This is a returned union rather than a thrown error on purpose: `instanceof`
 * does not survive Durable Object RPC serialisation, so an entry point that
 * caught a custom error class would be matching on a message string to pick a
 * status code.
 */
export type DecisionResult =
  | { ok: true }
  | {
      ok: false;
      /**
       * UPSTREAM_FAILED is in here because the alternative was worse: when the
       * Workflow service cannot be reached, reporting CONFLICT would tell the
       * caller the incident is not awaiting approval, which is a different and
       * untrue thing. src/index.ts maps this straight to the bound status.
       */
      code: "CONFLICT" | "NOT_FOUND" | "UPSTREAM_FAILED";
      message: string;
    };

// ---------------------------------------------------------------------------
// WebSocket envelope
// ---------------------------------------------------------------------------

/** Every frame, both directions, is exactly these two keys. */
export type Envelope<TType extends string, TData extends object> = {
  type: TType;
  data: TData;
};

export type ClientMessage =
  | Envelope<"human-message", { text: string }>
  | Envelope<"approve", { incidentId: string; reason?: string }>
  | Envelope<"reject", { incidentId: string; reason: string }>;

export type ServerMessage =
  | Envelope<
      "incident-opened",
      {
        incidentId: string;
        title: string;
        severity: Severity;
        status: IncidentStatus;
        createdAt: number;
      }
    >
  | Envelope<"timeline-event", { incidentId: string; event: TimelineEvent }>
  | Envelope<
      "workflow-progress",
      {
        incidentId: string;
        workflowId: string;
        step: WorkflowStepName;
        status: ProgressStatus;
        detail?: string;
      }
    >
  | Envelope<
      "status-changed",
      {
        incidentId: string;
        status: IncidentStatus;
        /**
         * Present when the severity moved. Escalation raises severity without
         * changing status, and the badge an on-call person reads first is the
         * severity - so a status-only frame would leave it stale while the
         * incident paged harder.
         */
        severity?: Severity;
      }
    >
  | Envelope<"error", { code: ErrorCode; message: string }>;

export type ClientMessageType = ClientMessage["type"];
export type ServerMessageType = ServerMessage["type"];

// ---------------------------------------------------------------------------
// Cross-unit surfaces
// ---------------------------------------------------------------------------

/** What the workflow reports on both edges of every step. */
export type TriageProgress = {
  step: WorkflowStepName;
  status: ProgressStatus;
  detail?: string;
};

/** Params the agent passes to the workflow when it starts a triage. */
export type TriageWorkflowParams = {
  incidentId: string;
  /** The on-call human's original report, verbatim. */
  report: string;
  room: string;
};

/** What GET /api/incidents/:id returns, and what the UI renders from. */
export type IncidentView = {
  incident: IncidentRow;
  events: TimelineEvent[];
};

/**
 * The three methods src/index.ts calls on an IncidentAgent stub. The agent
 * class must satisfy this; the typechecker is the enforcer.
 */
export type IncidentAgentRpc = {
  openIncidentFromText(text: string): Promise<{ incidentId: string }>;
  getIncidentView(incidentId: string): Promise<IncidentView | null>;
  submitDecision(
    incidentId: string,
    approved: boolean,
    reason?: string
  ): Promise<DecisionResult>;
};

// ---------------------------------------------------------------------------
// Tool calling
// ---------------------------------------------------------------------------

/**
 * One tool offered to the model.
 *
 * Deliberately Cloudflare's flat shape - name, description, parameters - and
 * not the OpenAI `{type:"function", function:{...}}` wrapper. The Workers AI
 * docs document the flat form and say nothing about accepting the wrapper, so
 * the flat form is the one that is known to work.
 */
export type ToolSpec = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
};

/** A tool the model asked for. `arguments` arrives already parsed. */
export type ToolCall = { name: string; arguments: Record<string, unknown> };

/** One turn of a tool-calling conversation. */
export type ChatTurn = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
};

export type ToolModelRequest = {
  messages: ChatTurn[];
  tools: ToolSpec[];
  maxTokens?: number;
};

export type ToolModelReply = { text: string; toolCalls: ToolCall[] };

/**
 * The tool-calling seam.
 *
 * Separate from TriageModel rather than bolted onto it: a tool loop needs the
 * whole message history, which `complete({system,user})` cannot express, and
 * widening TriageModel would have broken every existing caller and test for no
 * gain. Same discipline as TriageModel though - nothing calls env.AI directly,
 * so the suite still runs with no Cloudflare account.
 */
export type ToolCallingModel = { chat(req: ToolModelRequest): Promise<ToolModelReply> };

/** What one tool run produced, as the loop records it. */
export type ToolResult = {
  name: string;
  arguments: Record<string, unknown>;
  /** JSON-encoded, because that is what goes back to the model. */
  result: string;
  ok: boolean;
};

// ---------------------------------------------------------------------------
// Semantic recall
// ---------------------------------------------------------------------------

/** One recalled incident and how close it was. */
export type RecallHit = {
  incidentId: string;
  /** Cosine similarity in [0,1]; higher is closer. */
  score: number;
  title: string;
  severity: Severity;
  resolution: string;
};

/**
 * The recall seam.
 *
 * Vectorize has no local implementation, exactly like Workers AI, so the suite
 * would need an account the moment anything called it directly. An in-memory
 * implementation stands in for tests and computes real cosine similarity, so
 * the tests exercise the ranking rather than a stub that returns a fixed list.
 */
export type RecallIndex = {
  remember(memory: IncidentMemory, embedding: number[]): Promise<void>;
  search(
    embedding: number[],
    limit: number,
    excludeIncidentId?: string
  ): Promise<RecallHit[]>;
};

/** Turns text into a vector. Separate from RecallIndex so either can be faked alone. */
export type Embedder = { embed(text: string): Promise<number[]> };

// ---------------------------------------------------------------------------
// Fleet coordination
// ---------------------------------------------------------------------------

/** What one room tells the commander when an incident opens or ends. */
export type FleetReport = {
  incidentId: string;
  room: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  keywords: string;
  openedAt: number;
};

/** The commander's answer: is this part of something bigger? */
export type CorrelationVerdict = {
  correlated: boolean;
  /** Set when this incident was folded into a wider event. */
  parentId?: string;
  relatedIncidentIds: string[];
  /** One sentence for the timeline, written by the commander, not a model. */
  note: string;
};
