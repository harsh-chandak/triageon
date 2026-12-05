/**
 * The capped tool loop.
 *
 * One function: call the model, run whatever tools it asked for, feed the
 * results back, repeat until it answers in prose or the cap runs out.
 *
 * The cap is a bound decision and it is the whole reason this file is not three
 * lines of `while (true)`. A tool loop with no cap is an unbounded bill and an
 * unbounded latency, and the free Workers AI allocation is 10,000 neurons a
 * day. The second half of the decision matters just as much: the final turn is
 * made with no tools at all, which is what stops a triage ending having only
 * ever called tools and never said anything. A model offered tools on its last
 * turn will sometimes take them, and then there is no turn left to feed the
 * result into.
 *
 * Reaching the cap is not an error. The loop returns what it has with a note
 * recording that it stopped early, because a thin hypothesis in the timeline is
 * worth more to the person being paged than a failed step.
 */
import { UpstreamFailedError, ScriptedModelExhaustedError } from "./errors.js";
import { toolUsePrompt } from "./tools.js";
import type { BoundTools } from "./tools.js";
import type { TriagePrompt } from "./prompts.js";
import type {
  ChatTurn,
  ToolCallingModel,
  ToolModelReply,
  ToolResult
} from "../shared/types.js";

/**
 * Model turns per triage, inclusive of the forced prose turn. Four means three
 * rounds in which the model may call tools and one in which it must answer.
 */
export const MAX_TOOL_TURNS = 4;

export type ToolLoopRequest = {
  model: ToolCallingModel;
  tools: BoundTools;
  /** The system turn. Build it with `toolLoopPrompt`. */
  system: string;
  /** The user turn, carrying the fenced report. */
  user: string;
  /** Defaults to MAX_TOOL_TURNS. Floored at 1. */
  maxTurns?: number;
  /** Passed through to the model seam, which supplies its own default. */
  maxTokens?: number;
};

export type ToolLoopResult = {
  /** The model's prose. Never empty - an empty answer throws instead. */
  text: string;
  /** Every tool run, in the order the loop ran them. */
  calls: ToolResult[];
  /** How many times the model was called. */
  turns: number;
  /** True when the loop used its last turn and had to force prose. */
  stoppedAtCap: boolean;
  /** Set only when `stoppedAtCap`. One sentence, for the timeline. */
  note?: string;
  /**
   * The whole transcript, including the two-message pair per tool result. Kept
   * so a caller can show what the model was actually looking at - the single
   * most useful thing to have when a hypothesis comes out wrong.
   */
  messages: ChatTurn[];
};

/**
 * The bound tool-use prompt, wired to this loop's own cap.
 *
 * Exists so the round budget the prompt promises and the cap the loop enforces
 * cannot disagree. Telling the model it has three lookups and then cutting it
 * off after two is the kind of mismatch that reads as the model being bad at
 * its job.
 */
export const toolLoopPrompt = (
  report: string,
  tools: BoundTools,
  maxTurns: number = MAX_TOOL_TURNS
): TriagePrompt =>
  toolUsePrompt({
    report,
    specs: tools.specs,
    // One turn of the cap is spent on the forced prose answer, so the number of
    // rounds in which tools are on offer is one fewer.
    lookupRounds: Math.max(0, Math.trunc(maxTurns) - 1)
  });

const describe = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);

/**
 * Run the loop.
 *
 * Throws `UpstreamFailedError` in exactly one case: the loop finished with no
 * prose at all. That is not the cap decision being contradicted - the cap says
 * stopping early is fine, and it is, as long as there is something to show.
 * Zero prose is the bound llm failure convention instead ("a model call that
 * returns empty text ... the owning workflow step fails"), and the step failing
 * is better than storing a blank hypothesis.
 */
export const runToolLoop = async (request: ToolLoopRequest): Promise<ToolLoopResult> => {
  const { model, tools, system, user } = request;
  const maxTurns = Math.max(1, Math.trunc(request.maxTurns ?? MAX_TOOL_TURNS));

  const messages: ChatTurn[] = [
    { role: "system", content: system },
    { role: "user", content: user }
  ];
  const calls: ToolResult[] = [];

  let turns = 0;
  let text = "";
  let stoppedAtCap = false;

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const isFinalTurn = turn === maxTurns;
    turns = turn;

    let reply: ToolModelReply;
    try {
      reply = await model.chat({
        messages: [...messages],
        // The cap's second half: nothing is on offer on the last turn, so the
        // model has to answer. Empty rather than a shortened list, because a
        // tool the model can see is a tool it may call.
        tools: isFinalTurn ? [] : [...tools.specs],
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens })
      });
    } catch (cause) {
      // Rethrown untouched: it means the test called the model more often than
      // it scripted, which is a bug in the test. Converting it to
      // UPSTREAM_FAILED would hand it to the workflow's error path, where it
      // would look like a handled outage and the test would pass.
      if (cause instanceof ScriptedModelExhaustedError) throw cause;
      if (cause instanceof UpstreamFailedError) throw cause;
      throw new UpstreamFailedError(
        `Tool loop turn ${turn} failed: the model call threw (${describe(cause)}).`,
        cause
      );
    }

    const said = typeof reply.text === "string" ? reply.text.trim() : "";
    // Last non-empty answer wins. A model that explains itself on turn 2 and
    // then returns nothing but a tool call on turn 3 has still said something,
    // and its own earlier words are not placeholder prose - which is what the
    // bound failure convention forbids substituting.
    if (said !== "") text = said;

    if (isFinalTurn) {
      // A model can still emit tool calls when it was offered none. They are
      // not run: there is no turn left to feed a result into, and running them
      // would mean a side effect nobody ever sees the consequence of.
      stoppedAtCap = true;
      break;
    }

    if (reply.toolCalls.length === 0) break;

    // Several calls in one reply are handled but never required. Parallel tool
    // calling is not in the Workers AI docs for this model, so the loop must
    // not depend on it - and must not drop the extras if it happens anyway,
    // which is what taking only toolCalls[0] would do.
    for (const call of reply.toolCalls) {
      const result = await tools.run(call);
      calls.push(result);

      // The bound two-message result form: the call echoed back as an
      // assistant turn, then its result as a `tool` turn. No tool_call_id -
      // Workers AI documents none, so there is nothing to correlate with and
      // the pairing is positional.
      messages.push({ role: "assistant", content: JSON.stringify(call) });
      // `result.result` is already JSON, encoded by the tool that produced it.
      // Stringifying it again would send the model a quoted string containing
      // JSON instead of the object, which is the sort of thing that reads fine
      // in a log and quietly halves the loop's usefulness.
      messages.push({ role: "tool", content: result.result });
    }
  }

  if (text === "") {
    throw new UpstreamFailedError(
      `Tool loop failed: the model made ${calls.length} tool ` +
        `${calls.length === 1 ? "call" : "calls"} over ${turns} ` +
        `${turns === 1 ? "turn" : "turns"} and never returned any prose.`
    );
  }

  return {
    text,
    calls,
    turns,
    stoppedAtCap,
    ...(stoppedAtCap
      ? {
          note:
            `Tool loop reached its ${maxTurns}-turn cap after ${calls.length} tool ` +
            `${calls.length === 1 ? "call" : "calls"}; the final turn was made with no ` +
            `tools, so this answer is what the model had rather than everything it wanted.`
        }
      : {}),
    messages
  };
};
