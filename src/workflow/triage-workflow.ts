/**
 * TriageWorkflow: the durable six-step incident triage.
 *
 * Why this is a Workflow and not a method on the Durable Object: step four
 * ends with a human being. The draft sits at `await-approval` until somebody
 * on call reads it, which on a bad night is minutes and on a quiet one is
 * longer than any request, any alarm and any Durable Object's residency in
 * memory. Workflows are the only primitive here that can hold a half-finished
 * piece of work across an eviction and then carry on from where it stopped
 * rather than from the beginning.
 *
 * Why it extends `AgentWorkflow` and not `WorkflowEntrypoint`: the triage has
 * to talk back to the `IncidentAgent` that started it - that is where the
 * timeline, the SQLite database and the open WebSockets live. `AgentWorkflow`
 * gives this class `this.agent` (a typed stub for exactly that instance) and
 * `this.reportProgress()` (a callback the agent re-broadcasts to the browser),
 * so the workflow does not have to rediscover its own agent from a room name.
 *
 * WHAT DURABILITY BUYS, STEP BY STEP
 *
 * Every `step.do()` below caches its return value. Once a step has returned,
 * a retry or a resume replays that cached value instead of running the body
 * again. That is not merely an optimisation here, it is a correctness
 * requirement in three places:
 *
 *   1. `draft-update` produces the text a human approves. If the instance is
 *      evicted between the approval and `publish` - the likeliest eviction
 *      window in the whole run, because that gap contains a human - the
 *      replay must hand back the *same* draft. Re-running the model would
 *      publish prose nobody approved. This is the single most important line
 *      in the file.
 *   2. `recall-similar` reads the room's shared memory. The room keeps
 *      accumulating incidents while this one is parked, so a re-query later
 *      would return a different set and the hypothesis would stop following
 *      from the evidence recorded beside it.
 *   3. `collect-signals` stamps the sample signals with a clock reading. Cached,
 *      the signals keep the timestamps the hypothesis was written against.
 *
 * Step names are durable identity: renaming one changes which cached result a
 * retry picks up. Each name is therefore written once, in `STEP` below, and
 * `satisfies` ties that object to the bound `WorkflowStepName` enum - so a
 * step's durable identity and the name the UI lights up cannot drift apart,
 * and a seventh step cannot be added here without changing the enum.
 *
 * WHAT THIS WORKFLOW DOES NOT DO
 *
 * It does not write to the database and it does not set incident status. It
 * has no `sql` tag of its own - the agent owns the Durable Object's storage -
 * so per the bound relay convention the agent derives every write from the
 * three callbacks this class makes: `reportProgress` on both edges of every
 * step, `step.reportComplete` once at the end, and the automatic error
 * callback `AgentWorkflow` fires when `run()` throws.
 *
 * It reads from the agent twice, both inside durable steps: `getIncidentView`,
 * which is one of the three bound RPC methods, for the title and severity the
 * agent classified at open; and `recallSimilarForTriage`, the one method that
 * exists solely for this workflow, because the recall tables can only be
 * reached through the `sql` tag the agent holds.
 */
import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { NonRetryableError } from "cloudflare:workflows";
import type { IncidentAgent } from "../agent/incident-agent.js";
import { UpstreamFailedError, isUpstreamFailed } from "../llm/errors.js";
import { workersAiModel } from "../llm/model.js";
import type { TriageModel } from "../llm/model.js";
import { extractJsonObject, readString } from "../llm/parse.js";
import { statusUpdatePrompt } from "../llm/prompts.js";
import type {
  IncidentMemory,
  IncidentView,
  Severity,
  TriageProgress,
  TriageWorkflowParams,
  WorkflowStepName
} from "../shared/types.js";
import { collectSeededSignals, signalLines } from "./seeded-signals.js";
import { buildTools } from "../llm/tools.js";
import type { SignalLookup, ToolContext } from "../llm/tools.js";
import { runToolLoop, toolLoopPrompt } from "../llm/tool-loop.js";
import { workersAiToolModel } from "../llm/tool-model.js";
import type { CollectedSignals } from "./seeded-signals.js";

// ---------------------------------------------------------------------------
// Step identity
// ---------------------------------------------------------------------------

/**
 * The only place this file spells a step name.
 *
 * `step.do()` and the progress edge for a step both read from here, so the
 * cached-result key and the row the UI paints are the same string by
 * construction rather than by proofreading. `satisfies` is what makes a typo
 * or an invented seventh step a compile error instead of a step that silently
 * never matches its cache.
 */
/**
 * Which seeded signal lines answer which tool.
 *
 * The fixture's sources are the contract here, not the tool names: a tool asks
 * about error rates, and the lines that answer that question are the ones
 * whose `sample:` source says so. Keeping the mapping in one place means a new
 * fixture source is routed here rather than in three call sites.
 */
const LOOKUP_SOURCES: Record<SignalLookup, readonly string[]> = {
  "error-rate": ["error-rate", "exceptions"],
  "queue-health": ["queue-depth", "consumer-health", "retries"],
  "recent-deploys": ["deploys"]
};

const matchesLookup = (lookup: SignalLookup, line: string): boolean =>
  LOOKUP_SOURCES[lookup].some((source) => line.includes(source));

/** The `sample:` sources actually present, so an empty lookup can name them. */
const sourcesOf = (lines: readonly string[]): string[] => [
  ...new Set(lines.map((line) => line.split(" ")[0] ?? "").filter(Boolean))
];

const STEP = {
  signals: "collect-signals",
  recall: "recall-similar",
  hypothesis: "draft-hypothesis",
  update: "draft-update",
  approval: "await-approval",
  publish: "publish"
} as const satisfies Record<string, WorkflowStepName>;

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/**
 * How long the draft may sit waiting for a human before the instance gives up.
 *
 * Shorter than the 24-hour default `waitForEvent` would use, because this is
 * an in-progress incident: a status-page draft that nobody approved within the
 * hour has been overtaken by events, and failing is more honest than keeping a
 * stale draft armed. On expiry the error from `waitForEvent` propagates
 * unchanged and the incident lands in `failed`, not `rejected` - nobody
 * rejected it.
 */
const APPROVAL_TIMEOUT = "1 hour";

/** How many past incidents are worth putting in front of the model. */
const RECALL_LIMIT = 3;

/** Progress detail is a SQLite text column and a WebSocket frame; keep it bounded. */
const MAX_DETAIL = 1_500;

/**
 * The fixture read is a pure function over data compiled into the script. A
 * retry would compute the same answer from the same input, so retrying buys
 * nothing; the only way this step fails is a bad report, which is permanent.
 */
const FIXTURE_STEP = {
  retries: { limit: 0, delay: 0 },
  timeout: "30 seconds"
} as const;

/**
 * A Durable Object RPC. Eviction, a concurrent request and a storage hiccup
 * all look like a transient throw from here and all clear on a retry, so this
 * is the one step where retrying is the whole point.
 */
const RPC_STEP = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "30 seconds"
} as const;

/**
 * Inference. Workers AI rate-limits under load and occasionally answers the
 * JSON-only instruction with prose; both clear on a retry, so a parse failure
 * is treated as retryable rather than fatal. The step timeout sits above the
 * seam's own 30-second per-call deadline on purpose: the seam's error names
 * the model and the deadline, and that is the message worth surfacing, so the
 * seam must be the thing that times out, not the step.
 */
const MODEL_STEP = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "3 minutes"
} as const;

/** Freezing an already-computed outcome. No external call, so little to retry. */
const COMMIT_STEP = {
  retries: { limit: 2, delay: "1 second", backoff: "constant" },
  timeout: "30 seconds"
} as const;

// ---------------------------------------------------------------------------
// Step results
// ---------------------------------------------------------------------------

/** What `draft-hypothesis` settles: who this incident is, and what is wrong. */
export type Diagnosis = {
  /**
   * Title and severity as `IncidentAgent` classified them when the incident
   * was opened. They are read here rather than re-derived: classification maps
   * to none of the six bound step names, so the agent does that one inference
   * before it starts the workflow, and a second classification here would
   * spend another neuron to disagree with the row the UI is already showing.
   *
   * They are copied forward into the published record anyway, so the record
   * says what the triage actually reasoned about even if the row is edited
   * later.
   */
  title: string;
  severity: Severity;
  hypothesis: string;
};

/** What `publish` freezes and hands to the completion callback. */
export type PublishedUpdate = {
  incidentId: string;
  title: string;
  severity: Severity;
  /** The exact text the human approved. */
  update: string;
  /** The internal diagnosis, which the agent stores as the recall resolution. */
  hypothesis: string;
  /** Epoch milliseconds, per the bound timestamp convention. */
  publishedAt: number;
  /**
   * Where the signals came from, carried into the published record so the
   * recall-memory row the agent writes from this payload cannot later be read
   * as though the triage had seen live telemetry.
   */
  signalProvenance: CollectedSignals["provenance"];
  /** Which sample bundle the triage was actually built on. */
  signalBundleId: string;
};

// ---------------------------------------------------------------------------
// Model-output parsing
// ---------------------------------------------------------------------------

/**
 * Every parse failure below raises `UpstreamFailedError`, never a placeholder.
 *
 * The bound failure convention is explicit that no unit may substitute
 * invented prose for a failed model call, and this is the file where that
 * temptation lives: a `?? "We are investigating."` here would publish a
 * status update the model never wrote and nobody noticed was synthetic.
 */
const requireJson = (text: string, what: string): Record<string, unknown> => {
  const object = extractJsonObject(text);
  if (object === null) {
    throw new UpstreamFailedError(
      `The model's ${what} reply contained no JSON object (${text.length} chars).`
    );
  }
  return object;
};

const requireString = (
  object: Record<string, unknown>,
  key: string,
  what: string
): string => {
  const value = readString(object, key);
  if (value === null) {
    throw new UpstreamFailedError(`The model's ${what} reply had no usable "${key}".`);
  }
  return value;
};

// ---------------------------------------------------------------------------
// Progress detail
// ---------------------------------------------------------------------------

const clamp = (text: string): string =>
  text.length <= MAX_DETAIL ? text : `${text.slice(0, MAX_DETAIL - 1)}…`;

/**
 * Turn a thrown value into the detail string for the `failed` edge.
 *
 * An error crossing the Workflow boundary arrives as a plain `Error` with its
 * class gone, so `UpstreamFailedError` cannot be recognised by `instanceof` on
 * the other side. The bound code is therefore written into the text here,
 * while the class is still intact, which is what lets the agent record the
 * timeline error with code UPSTREAM_FAILED instead of guessing.
 */
const describeFailure = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return clamp(isUpstreamFailed(error) ? `UPSTREAM_FAILED: ${message}` : message);
};

// ---------------------------------------------------------------------------

export class TriageWorkflow extends AgentWorkflow<
  IncidentAgent,
  TriageWorkflowParams,
  TriageProgress,
  Env
> {
  async run(
    event: AgentWorkflowEvent<TriageWorkflowParams>,
    step: AgentWorkflowStep
  ): Promise<PublishedUpdate> {
    const { incidentId, report, room } = event.payload;

    // Built here rather than injected because a Workflow is constructed by the
    // runtime, so there is no call site to inject at. The seam still earns its
    // keep: this is the only `env.AI` reference in the unit, and the tests stub
    // whole steps so no test ever reaches it.
    const model: TriageModel = workersAiModel(this.env.AI);
    // The tool-calling seam. Same discipline: the tests stub the steps these
    // are used in, so neither is ever reached without an account.
    const toolModel = workersAiToolModel(this.env.AI);

    // Exactly one step is ever in flight, so a single cursor is enough to tell
    // the agent which step failed. Tracking it this way rather than wrapping
    // every step in its own try/catch keeps the sequence below readable as the
    // six-line procedure it is.
    let current: WorkflowStepName = STEP.signals;

    try {
      // ----------------------------------------------------------------- 1
      await this.edge(STEP.signals, "running");
      const signals = await step.do(STEP.signals, FIXTURE_STEP, async () => {
        if (report.trim() === "") {
          // A blank report cannot become a triage no matter how many times it
          // is retried, so this is the one genuinely non-retryable failure in
          // the run. Retrying it would burn the step's budget to reach the same
          // answer three attempts later.
          throw new NonRetryableError(`Incident ${incidentId} was opened with an empty report.`);
        }
        return collectSeededSignals(report, Date.now());
      });
      const lines = signalLines(signals);
      await this.edge(
        STEP.signals,
        "complete",
        `${signals.note} bundle=${signals.bundleId}, ${signals.signals.length} signal(s):\n` +
          lines.map((l) => `- ${l}`).join("\n")
      );

      // ----------------------------------------------------------------- 2
      current = STEP.recall;
      await this.edge(STEP.recall, "running");
      // Recall is enrichment, not a precondition: the hypothesis prompt is
      // written to cope with an empty list, so a room whose memory cannot be
      // read should still get a triage. The retry budget on the step is spent
      // first - a Durable Object RPC fails transiently for reasons that clear -
      // and only an exhausted budget degrades to no recall.
      //
      // The degraded edge is reported `failed`, and the triage continues past
      // it. That is what the progress enum is for: a step failing is not the
      // incident failing. Reporting `complete` here would be a lie the UI could
      // not see through, and a room whose memory is never consulted would look
      // like a room with no history.
      let recalled: IncidentMemory[] = [];
      try {
        recalled = await step.do(STEP.recall, RPC_STEP, () =>
          this.recallSimilar(incidentId, report)
        );
        await this.edge(
          STEP.recall,
          "complete",
          recalled.length === 0
            ? "No similar past incident in this room's memory."
            : `Recalled ${recalled.length}: ` +
                recalled.map((m) => `${m.title} [${m.severity}]`).join("; ")
        );
      } catch (error) {
        await this.edge(STEP.recall, "failed", describeFailure(error));
      }

      // ----------------------------------------------------------------- 3
      current = STEP.hypothesis;
      await this.edge(STEP.hypothesis, "running");
      const diagnosis = await step.do<Diagnosis>(
        STEP.hypothesis,
        MODEL_STEP,
        async () => {
          // The read and the inference share one step because the step is the
          // retry unit: pairing them means whatever this step returns is
          // internally consistent, and a retry can never attach a fresh
          // hypothesis to a severity read before someone changed it.
          // The cast is not laziness. `IncidentView` carries
          // `TimelineEvent.meta: Record<string, unknown> | null`, and `unknown`
          // is not `Rpc.Serializable`, so the Durable Object stub's declared
          // return type for this method collapses to `null` and the real branch
          // is unreachable in the type system. The values do cross the boundary
          // intact - structured clone has no trouble with them - so the fix
          // belongs in the shared type (a JSON value type for `meta`), not
          // here. src/index.ts has the same latent problem; it only gets away
          // with it because it hands the result straight to Response.json.
          const view = (await this.agent.getIncidentView(incidentId)) as IncidentView | null;
          if (view === null) {
            // The agent is the only minter of incident ids and it opens the
            // row before it starts the workflow, so a miss here means the row
            // is gone. No number of retries brings it back.
            throw new NonRetryableError(`Incident ${incidentId} is not in room ${room}.`);
          }

          // The investigation, as a tool loop rather than a single prompt.
          //
          // The six steps stay: this runs INSIDE one of them, so the loop
          // inherits the step's durability and its cached result on retry,
          // while the model gets to decide what to look at. Replacing the
          // workflow with a free-running loop would have traded the hard part
          // (surviving eviction, parking for a human) for the fashionable one.
          const tools = buildTools({
            // The fixture is already collected and frozen in step 1, so a tool
            // call reads exactly the evidence the step was given. Looking it up
            // again here would let a retry see different signals from the
            // hypothesis that was written against them.
            lookupSignals: (lookup: SignalLookup) => {
              const observations = lines.filter((line) => matchesLookup(lookup, line));
              // An empty answer has to say it is empty AND what does exist,
              // or the model simply asks again. Observed live: a queue-backlog
              // incident has no error-rate or deploy lines, so those two tools
              // returned nothing and the model spent all four turns retrying
              // them instead of reasoning about the queue signals it did have.
              const note =
                observations.length > 0
                  ? signals.note
                  : `${signals.note} No ${lookup} signals exist in bundle ` +
                    `${signals.bundleId}; the sources it does carry are ` +
                    `${sourcesOf(lines).join(", ")}. Asking again will return this same answer.`;
              return { bundleId: signals.bundleId, note, observations };
            },
            searchPastIncidents: (query, max) =>
              this.agent.recallSimilarForTriage(incidentId, query, max),
            escalate: (request) =>
              this.agent.applyToolEscalation(incidentId, request.to, request.reason)
          } satisfies ToolContext);

          // What recall found is put in front of the model unconditionally,
          // not left to whether it chooses to call search_past_incidents. The
          // tool lets it look for MORE; this makes sure the room's memory
          // always reaches the hypothesis. Leaving it to the tool would mean
          // recall silently did nothing on every triage where the model did
          // not think to ask, which is indistinguishable from having no memory.
          const prompt = toolLoopPrompt(report, tools);
          const user =
            recalled.length === 0
              ? prompt.user
              : `${prompt.user}\n\nAlready recalled from this room's own history ` +
                `(precedent, not proof - say so if the current evidence disagrees):\n` +
                recalled
                  .map((m) => `  - [${m.severity}] ${m.title} - resolved by: ${m.resolution}`)
                  .join("\n");

          const investigation = await runToolLoop({
            model: toolModel,
            tools,
            system: prompt.system,
            user
          });

          // One RPC for the whole batch, inside the step, so a retry replays a
          // cached result instead of writing the calls a second time.
          if (investigation.calls.length > 0) {
            await this.agent.recordToolCalls(incidentId, investigation.calls);
          }

          // The loop's last turn is made with no tools offered, so what comes
          // back is prose and not the JSON envelope the single-shot prompt used
          // to ask for. Parsing it as JSON is what failed every triage on the
          // first deploy of this change: the loop had done its job and the step
          // threw on the shape. runToolLoop already refuses to return empty
          // text, so there is nothing left to validate here.
          return {
            title: view.incident.title,
            severity: view.incident.severity,
            hypothesis: investigation.stoppedAtCap
              ? `${investigation.text.trim()}\n\n(${investigation.note})`
              : investigation.text.trim()
          };
        }
      );
      await this.edge(
        STEP.hypothesis,
        "complete",
        `[${diagnosis.severity}] ${diagnosis.title}\n${diagnosis.hypothesis}`
      );

      // ----------------------------------------------------------------- 4
      current = STEP.update;
      await this.edge(STEP.update, "running");
      const draft = await step.do(STEP.update, MODEL_STEP, async () => {
        const written = await model.complete({
          ...statusUpdatePrompt({
            title: diagnosis.title,
            severity: diagnosis.severity,
            hypothesis: diagnosis.hypothesis,
            signals: lines
          }),
          maxTokens: 300
        });
        return requireString(requireJson(written.text, "status update"), "update", "status update");
      });
      await this.edge(STEP.update, "complete", draft);

      // ----------------------------------------------------------------- 5
      current = STEP.approval;
      // The `running` edge of this step is what the agent watches for: seeing
      // it is what moves the incident to `awaiting_approval` and lights up the
      // approve and reject controls. So the draft itself goes in the detail -
      // the human is told what they are approving in the same frame that asks
      // them to approve it, rather than having to go and find it.
      await this.edge(STEP.approval, "running", draft);

      // `waitForApproval` is `step.waitForEvent` plus the decision. The step
      // name is passed explicitly because the SDK would otherwise use
      // "wait-for-approval", and the bound step vocabulary says
      // `await-approval`: a step name is durable identity, so the default
      // would quietly put this instance's parked state under a name the UI
      // never draws and a resumed instance would not recognise.
      //
      // No `try` around this. A rejection must reach the runtime as a failure:
      // the agent has already recorded `rejected` from the decision itself, and
      // its error callback is written not to overwrite a terminal status, so
      // letting the error propagate is what distinguishes "a human said no"
      // from "the triage broke".
      const approval = await this.waitForApproval<{ reason?: string } | undefined>(step, {
        stepName: STEP.approval,
        timeout: APPROVAL_TIMEOUT
      });
      await this.edge(
        STEP.approval,
        "complete",
        approval?.reason === undefined ? "Approved." : `Approved: ${approval.reason}`
      );

      // ----------------------------------------------------------------- 6
      current = STEP.publish;
      await this.edge(STEP.publish, "running");
      // This step does no I/O, and that is the point: it is the commit. It
      // freezes the approved text and the publication time into one cached
      // value, so if the instance is evicted between here and the completion
      // callback below, the replay reports the identical record. Without the
      // step, `publishedAt` would be re-read from the clock on replay and the
      // published timeline entry would disagree with itself.
      const published = await step.do<PublishedUpdate>(STEP.publish, COMMIT_STEP, async () => ({
        incidentId,
        title: diagnosis.title,
        severity: diagnosis.severity,
        update: draft,
        hypothesis: diagnosis.hypothesis,
        publishedAt: Date.now(),
        signalProvenance: signals.provenance,
        signalBundleId: signals.bundleId
      }));
      await this.edge(STEP.publish, "complete", published.update);

      // Durable and idempotent - the SDK wraps it in a step of its own, which
      // is why it is called out here at the top level and never from inside a
      // `step.do` body: Workflows do not allow a step within a step. This is
      // the callback the agent turns into status `published` and into the
      // recall-memory row, so it carries everything that row needs.
      await step.reportComplete(published);
      return published;
    } catch (error) {
      // The `failed` edge for whichever step was in flight. `AgentWorkflow`
      // separately reports the error itself when `run()` throws, so this is
      // not the error report - it is the sixth row of the UI's step list
      // turning red, which the error callback alone would not do.
      await this.edge(current, "failed", describeFailure(error));
      throw error;
    }
  }

  /**
   * One progress frame.
   *
   * Deliberately not wrapped in a durable step. These frames are idempotent UI
   * paint: the browser keeps a six-row list and sets a row's state, so a
   * repeated frame after a resume repaints the same row the same colour. Making
   * them durable would double the number of steps in the instance and put a
   * dozen framework-generated names into the same namespace as the six bound
   * ones, for no behaviour.
   */
  private edge(
    step: WorkflowStepName,
    status: TriageProgress["status"],
    detail?: string
  ): Promise<void> {
    return this.reportProgress(
      detail === undefined ? { step, status } : { step, status, detail: clamp(detail) }
    );
  }

  /**
   * Ask the agent what it remembers that resembles this incident.
   *
   * This is the only method this workflow calls on the agent, and the only
   * place the triage reads the database at all. Everything the workflow writes
   * goes over the framework callbacks instead, so the surface the agent has to
   * expose for the workflow is this one signature.
   *
   * The raw report goes over the wire rather than a keyword string: how a
   * report becomes the lowercase space-separated form that
   * `incident_memories.keywords` is matched against is an open subject owned by
   * the memory and llm units, and extracting it here would settle that subject
   * from the wrong unit. `recallSimilar` in the store accepts a string and
   * tokenises it, so handing over the report works whichever way that subject
   * is settled.
   *
   * The failure is re-wrapped so the progress detail can distinguish "memory
   * could not be read" from "memory holds nothing like this", which otherwise
   * both arrive as an empty list.
   */
  private async recallSimilar(
    incidentId: string,
    report: string
  ): Promise<IncidentMemory[]> {
    try {
      return await this.agent.recallSimilarForTriage(incidentId, report, RECALL_LIMIT);
    } catch (error) {
      throw new Error(
        `Recall memory was unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
