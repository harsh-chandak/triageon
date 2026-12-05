/**
 * The tool-calling seam.
 *
 * `src/llm/model.ts` already seams plain completions; this is the same
 * discipline for the function-calling path, and for the same hard reason: the
 * `AI` binding has no local implementation, the suite runs with
 * `remoteBindings: false`, and `tests/tools.test.ts` must pass on a fresh clone
 * with no Cloudflare account. Nothing outside this file calls `env.AI` for a
 * tool-calling turn - production wiring passes `workersAiToolModel(env.AI)` and
 * tests pass `scriptedToolModel([...])`.
 *
 * It is a second seam rather than a widening of `TriageModel` because a tool
 * loop needs the whole message history, which `complete({system,user})` cannot
 * express. See the note on `ToolCallingModel` in src/shared/types.ts.
 *
 * Everything about the wire format here is the Workers AI function-calling
 * shape, not the OpenAI one: tools are flat `{name, description, parameters}`,
 * a reply carries a `tool_calls` array whose entries are `{name, arguments}`
 * with `arguments` already parsed, and no `tool_call_id` exists. Guessing the
 * OpenAI wrapper is the easiest way to have the tools silently ignored.
 */
import { DEFAULT_MODEL_ID, DEFAULT_TIMEOUT_MS } from "./model.js";
import { ScriptedModelExhaustedError, UpstreamFailedError } from "./errors.js";
import type {
  ChatTurn,
  ToolCall,
  ToolCallingModel,
  ToolModelReply,
  ToolModelRequest,
  ToolSpec
} from "../shared/types.js";

/**
 * Workers AI defaults `max_tokens` to 256. That budget has to cover a tool
 * call's JSON on the middle turns and a paragraph of timeline prose on the
 * last one, and 256 truncates the second of those often enough to matter - a
 * half-written sentence is worse than a short one. Set deliberately rather
 * than inherited, and larger than `DEFAULT_MAX_TOKENS` in ./model.ts because
 * that one answers small strict JSON prompts and this one does not.
 */
export const DEFAULT_TOOL_MAX_TOKENS = 1024;

/**
 * The one `ai.run()` shape this seam uses.
 *
 * Narrowed once, here, for the same reason ./model.ts narrows its own: the
 * generated `Ai.run` is eight overloads keyed on a literal model id with a
 * union output, and spreading `any` across every use site to cope with that is
 * how a wire-format mistake stops being a type error. The runtime readers below
 * are what make the narrowing honest.
 */
type ToolRun = (
  model: string,
  inputs: {
    messages: ChatTurn[];
    tools?: ToolSpec[];
    max_tokens?: number;
  }
) => Promise<unknown>;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * Pull the prose out of whatever `ai.run()` resolved to.
 *
 * Deliberately returns `""` and not `null` where ./model.ts's `textOf` returns
 * `null`: there, no text is a failure, because the only thing a completion is
 * for is its text. Here a reply that is nothing but `tool_calls` is the normal,
 * healthy middle of a loop. Emptiness is the loop's business to judge, once, at
 * the end - not this function's.
 *
 * The `response`-is-an-object branch is not defensive padding. ./model.ts
 * documents finding it against the live binding: the docs say
 * `response: string`, and when the model emits JSON the binding parses it
 * first, so `response` arrives as an object and a naive reader sees nothing. A
 * tool-calling reply is the most JSON-shaped output this app asks for, so that
 * lesson applies here harder than it did there.
 */
const textOf = (out: unknown): string => {
  if (typeof out === "string") return out;
  const o = asRecord(out);
  if (!o) return "";

  const choices = o.choices;
  if (Array.isArray(choices)) {
    const message = asRecord(asRecord(choices[0])?.message);
    const content = message?.content;
    if (typeof content === "string" && content !== "") return content;
  }

  const response = o.response;
  if (typeof response === "string") return response;
  if (response !== undefined && response !== null && typeof response === "object") {
    try {
      return JSON.stringify(response);
    } catch {
      return "";
    }
  }
  return "";
};

/**
 * Read a tool call's arguments.
 *
 * The documented contract is that `arguments` arrives already parsed, and that
 * is the path this relies on. A JSON string is accepted too because the binding
 * has already been caught answering in an OpenAI-shaped envelope for plain
 * chat, where arguments are a string - accepting both costs three lines and
 * removes a whole class of silent no-op.
 *
 * Unparseable argument JSON becomes `{}` rather than an exception. That is not
 * swallowing the error: `{}` is missing every required argument, so the tool's
 * own validation answers with a readable BAD_ARGUMENT result the model can
 * correct on its next turn, which is exactly what the bound convention asks
 * for. Throwing here would turn a recoverable model mistake into a failed
 * incident.
 */
const argumentsOf = (raw: unknown): Record<string, unknown> => {
  const direct = asRecord(raw);
  if (direct) return direct;
  if (typeof raw === "string" && raw.trim() !== "") {
    try {
      return asRecord(JSON.parse(raw) as unknown) ?? {};
    } catch {
      return {};
    }
  }
  return {};
};

/** One entry of a `tool_calls` array, flat form preferred, nested tolerated. */
const toolCallOf = (entry: unknown): ToolCall | null => {
  const e = asRecord(entry);
  if (!e) return null;
  // Flat `{name, arguments}` is what the Workers AI docs show. `function` is
  // the OpenAI nesting, read only as a fallback - never produced.
  const source = asRecord(e.function) ?? e;
  const name = source.name;
  if (typeof name !== "string" || name === "") return null;
  return { name, arguments: argumentsOf(source.arguments) };
};

const isToolCall = (c: ToolCall | null): c is ToolCall => c !== null;

/** Every tool call in a reply, in the order the model asked for them. */
const toolCallsOf = (out: unknown): ToolCall[] => {
  const o = asRecord(out);
  if (!o) return [];

  const direct = o.tool_calls;
  if (Array.isArray(direct)) return direct.map(toolCallOf).filter(isToolCall);

  const choices = o.choices;
  if (Array.isArray(choices)) {
    const nested = asRecord(asRecord(choices[0])?.message)?.tool_calls;
    if (Array.isArray(nested)) return nested.map(toolCallOf).filter(isToolCall);
  }
  return [];
};

export type WorkersAiToolModelOptions = {
  /** Per-call deadline in milliseconds. */
  timeoutMs?: number;
};

/**
 * The production tool model: Workers AI through the `AI` binding.
 *
 * No API token anywhere in this path, which is why the repo needs no secret to
 * run. The timeout exists for the same reason ./model.ts has one - `ai.run()`
 * exposes no deadline of its own and the bound failure convention names
 * timeouts explicitly.
 */
export const workersAiToolModel = (
  ai: Ai,
  modelId: string = DEFAULT_MODEL_ID,
  options: WorkersAiToolModelOptions = {}
): ToolCallingModel => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = ai.run.bind(ai) as unknown as ToolRun;

  return {
    async chat({ messages, tools, maxTokens }) {
      // `tools` is omitted, not sent as `[]`, when the caller offers none. The
      // loop's last turn is deliberately tool-less, and an empty array is an
      // input the Workers AI docs do not describe; omitting the key is the
      // documented way to ask for a plain completion.
      const inputs: Parameters<ToolRun>[1] = {
        messages: [...messages],
        max_tokens: maxTokens ?? DEFAULT_TOOL_MAX_TOKENS,
        ...(tools.length > 0 ? { tools: [...tools] } : {})
      };

      const inference = run(modelId, inputs);

      let timer: ReturnType<typeof setTimeout> | undefined;
      let out: unknown;
      try {
        out = await Promise.race([
          inference,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new UpstreamFailedError(
                    `Workers AI (${modelId}) did not answer a tool-calling turn within ${timeoutMs}ms.`
                  )
                ),
              timeoutMs
            );
          })
        ]);
      } finally {
        // Without this the pending timer holds the request's IO context open
        // for the full timeout after a fast success.
        if (timer !== undefined) clearTimeout(timer);
      }

      // No emptiness check here. A reply with tool calls and no prose is the
      // normal middle of a loop; only the loop knows whether it has run out of
      // turns to get prose from, so only the loop may call empty a failure.
      return { text: textOf(out), toolCalls: toolCallsOf(out) };
    }
  };
};

/**
 * One queued reply for `scriptedToolModel`.
 *
 * - a string is prose with no tool calls, which is the commonest script line
 * - a full `ToolModelReply` scripts tool calls
 * - an `Error` is thrown, which is how a test scripts an upstream outage
 * - a function receives the request, so a reply can depend on what the loop
 *   actually sent - the only way to assert on the growing message history or
 *   on the tool list from inside the script
 */
export type ScriptedToolReply =
  | string
  | ToolModelReply
  | Error
  | ((request: ToolModelRequest) => string | ToolModelReply | Error);

export type ScriptedToolModel = ToolCallingModel & {
  /** Every request the loop made, in order. Assert on prompts and tools here. */
  readonly calls: readonly ToolModelRequest[];
  /** Replies still queued. */
  readonly remaining: number;
};

/**
 * The offline tool model. This is what makes `tests/tools.test.ts` runnable
 * with no Cloudflare account, so it is a real test double: replies come back in
 * the order they were queued, every request is recorded, and running out is an
 * error.
 *
 * Running out throws rather than resolving to empty text, because empty text is
 * a legitimate scripted case - the loop must turn it into UPSTREAM_FAILED - and
 * a test that called the model more often than it scripted is a different
 * thing. It has to be distinguishable from the failure path it would otherwise
 * impersonate.
 *
 * It reuses `ScriptedModelExhaustedError` rather than declaring a parallel
 * class. The situation is identical (the code under test made one more model
 * call than the test scripted), the remedy sentence the error already carries
 * is the right one, and a second class for one concept would mean every caller
 * that wants to catch "the test under-scripted" has to know which seam threw.
 */
export const scriptedToolModel = (
  replies: readonly ScriptedToolReply[]
): ScriptedToolModel => {
  const queue = [...replies];
  const calls: ToolModelRequest[] = [];
  let index = 0;

  return {
    get calls() {
      return calls;
    },
    get remaining() {
      return queue.length - index;
    },
    async chat(request) {
      // Snapshotted, not stored by reference: the loop appends to its own
      // message array between turns, so a stored reference would make every
      // recorded call look like the last one.
      calls.push({
        messages: [...request.messages],
        tools: [...request.tools],
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens })
      });

      if (index >= queue.length) {
        throw new ScriptedModelExhaustedError(index, queue.length);
      }
      const reply = queue[index++]!;
      const resolved = typeof reply === "function" ? reply(request) : reply;
      if (resolved instanceof Error) throw resolved;
      if (typeof resolved === "string") return { text: resolved, toolCalls: [] };
      return resolved;
    }
  };
};
