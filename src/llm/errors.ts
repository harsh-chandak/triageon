/**
 * The two error classes this unit throws.
 *
 * They are deliberately different things: one is a production failure the
 * workflow is expected to catch and record, the other is a bug in a test.
 * Collapsing them into one class would let a test that under-scripted its
 * model pass through the workflow's UPSTREAM_FAILED path and look like a
 * handled upstream outage instead of the mistake it is.
 */
import type { ErrorCode } from "../shared/types.js";

/**
 * A model call that threw, timed out, returned empty text, or returned
 * something that could not be parsed into the shape the prompt asked for.
 *
 * `code` is the bound error code so a caller can put it straight into the
 * bound error body or an `error` timeline event without a lookup table. The
 * `isUpstreamFailed` guard duck-types on that property rather than using
 * `instanceof`, because an error crossing a Durable Object or Workflow
 * boundary arrives with its class gone.
 */
export class UpstreamFailedError extends Error {
  readonly code: Extract<ErrorCode, "UPSTREAM_FAILED"> = "UPSTREAM_FAILED";

  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "UpstreamFailedError";
  }
}

export const isUpstreamFailed = (
  value: unknown
): value is { code: "UPSTREAM_FAILED"; message: string } =>
  typeof value === "object" &&
  value !== null &&
  (value as { code?: unknown }).code === "UPSTREAM_FAILED";

/**
 * `scriptedModel` was asked for one more reply than it was given.
 *
 * This is never an upstream failure: it means the code under test called the
 * model more often than the test scripted. It is thrown so that case fails
 * loudly instead of resolving to `undefined` text, and `callModel` rethrows it
 * untouched so it cannot be mistaken for UPSTREAM_FAILED.
 */
export class ScriptedModelExhaustedError extends Error {
  constructor(
    readonly callIndex: number,
    readonly scriptedCount: number
  ) {
    super(
      `scriptedModel ran out of replies: the code under test made model call ` +
        `#${callIndex + 1} but only ${scriptedCount} ` +
        `${scriptedCount === 1 ? "reply was" : "replies were"} scripted. ` +
        `Queue another reply, or stop the extra call.`
    );
    this.name = "ScriptedModelExhaustedError";
  }
}
