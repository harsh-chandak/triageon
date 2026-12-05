/**
 * The LLM provider seam.
 *
 * Nothing else in this repo touches `env.AI`. `IncidentAgent` and
 * `TriageWorkflow` take a `TriageModel` and call `complete()`; production
 * wiring passes `workersAiModel(env.AI)` and tests pass `scriptedModel([...])`.
 *
 * The seam is not decoration. The Workers AI binding has no local
 * implementation: it runs remotely even under `wrangler dev`, and the test
 * suite is configured with `remoteBindings: false` precisely so that a fresh
 * clone needs no Cloudflare account. An un-seamed `env.AI.run()` would make
 * every test that reaches the model require credentials and a network.
 */
import { UpstreamFailedError, ScriptedModelExhaustedError } from "./errors.js";

/** One completion request. `maxTokens` defaults per call site, not here. */
export type CompletionRequest = {
  system: string;
  user: string;
  maxTokens?: number;
};

/** What a model gives back. Only the text; token counts are not used here. */
export type Completion = { text: string };

/** The whole provider interface: one method, one shape in, one shape out. */
export type TriageModel = {
  complete(request: CompletionRequest): Promise<Completion>;
};

/**
 * The bound Workers AI model id, taken from the model's own Cloudflare docs
 * page. This is the only occurrence of the string in `src/`, so swapping
 * models is a one-line change and no unit can hardcode a stale id.
 */
export const DEFAULT_MODEL_ID = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/** Used when a call site does not ask for a specific budget. */
export const DEFAULT_MAX_TOKENS = 512;

/**
 * How long a single inference may take before it is treated as an upstream
 * failure. The bound failure-handling convention names timeouts explicitly,
 * and `ai.run()` exposes no deadline of its own, so the seam enforces one.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The one `ai.run()` shape this seam uses: a non-streaming chat completion.
 *
 * The generated `Ai.run` has eight overloads keyed on a literal model id, and
 * its declared output for this model is a union of `{ response: string }`, a
 * bare `string` and an async-batch handle. Narrowing to the call we actually
 * make, once, in one place, is what keeps this file free of `any` at every
 * use site - and the runtime check in `textOf` below is what makes the
 * narrowing honest rather than a cast we hope is true.
 */
type ChatRun = (
  model: string,
  inputs: {
    messages: { role: "system" | "user"; content: string }[];
    max_tokens?: number;
  }
) => Promise<unknown>;

/**
 * Pull the generated text out of whatever `ai.run()` resolved to.
 *
 * Returns `null` rather than throwing: the caller turns a missing or empty
 * response into UPSTREAM_FAILED with a message that names the model, which is
 * more useful than a type error raised here.
 */
const textOf = (out: unknown): string | null => {
  if (typeof out === "string") return out;
  if (typeof out !== "object" || out === null) return null;
  const o = out as Record<string, unknown>;

  // Workers AI answers with an OpenAI-shaped chat completion, so the text the
  // model actually produced is here. Preferred over `response` because it is
  // always the raw string, whatever the content happens to look like.
  const choices = o.choices;
  if (Array.isArray(choices)) {
    const message = (choices[0] as { message?: { content?: unknown } } | undefined)?.message;
    if (typeof message?.content === "string" && message.content !== "") return message.content;
  }

  const response = o.response;
  if (typeof response === "string") return response;

  // The documented shape is `response: string`, and that is not what arrives
  // when the model emits valid JSON: the binding parses it first, so `response`
  // is an object. Found by probing the live binding after every triage failed
  // with "returned no text; got object" while the suite was green, because the
  // scripted model in the tests could only ever return a string.
  //
  // Re-serialising is right rather than lucky: every caller of this seam parses
  // the text as JSON anyway, so handing back the JSON it expected loses nothing.
  if (typeof response === "object" && response !== null) {
    try {
      return JSON.stringify(response);
    } catch {
      return null;
    }
  }
  return null;
};

export type WorkersAiModelOptions = {
  /** Per-call deadline in milliseconds. */
  timeoutMs?: number;
};

/**
 * The production model: Workers AI through the `AI` binding.
 *
 * No API token is involved anywhere in this path - that is why the repo needs
 * no secret to run - and no streaming, because every caller needs the whole
 * text before it can parse or store it.
 */
export const workersAiModel = (
  ai: Ai,
  modelId: string = DEFAULT_MODEL_ID,
  options: WorkersAiModelOptions = {}
): TriageModel => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = ai.run.bind(ai) as unknown as ChatRun;

  return {
    async complete({ system, user, maxTokens }) {
      const inference = run(modelId, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: user }
        ],
        max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS
      });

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
                    `Workers AI (${modelId}) did not answer within ${timeoutMs}ms.`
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

      const text = textOf(out);
      if (text === null) {
        throw new UpstreamFailedError(
          `Workers AI (${modelId}) returned no text; got ${typeof out}.`
        );
      }
      return { text };
    }
  };
};

/**
 * One queued reply for `scriptedModel`.
 *
 * - a string resolves as the model's text
 * - a function is called with the request, so a reply can depend on the prompt
 *   (useful when a unit makes several calls and the order is not obvious)
 * - an `Error` is thrown, which is how a test scripts an upstream outage
 *   without writing a throwing closure
 */
export type ScriptedReply =
  | string
  | Error
  | ((request: CompletionRequest) => string | Error);

export type ScriptedModel = TriageModel & {
  /** Every request made, in order. Assert on prompts through this. */
  readonly calls: readonly CompletionRequest[];
  /** Replies still queued. */
  readonly remaining: number;
};

/**
 * The offline model. This is what makes the whole suite runnable with no
 * Cloudflare account, so it is a real test double rather than a stub: replies
 * come back in the order they were queued, every request is recorded for
 * assertions, and running out is an error.
 *
 * Running out throws `ScriptedModelExhaustedError` rather than resolving to
 * empty text, because empty text is a legitimate scripted case (it must
 * surface as UPSTREAM_FAILED). A test that called the model more often than it
 * scripted is a different thing - a bug in the test - and it has to be
 * distinguishable from the failure path it would otherwise impersonate.
 */
export const scriptedModel = (replies: readonly ScriptedReply[]): ScriptedModel => {
  const queue = [...replies];
  const calls: CompletionRequest[] = [];
  let index = 0;

  return {
    get calls() {
      return calls;
    },
    get remaining() {
      return queue.length - index;
    },
    async complete(request) {
      calls.push(request);
      if (index >= queue.length) {
        throw new ScriptedModelExhaustedError(index, queue.length);
      }
      const reply = queue[index++]!;
      const resolved = typeof reply === "function" ? reply(request) : reply;
      if (resolved instanceof Error) throw resolved;
      return { text: resolved };
    }
  };
};
