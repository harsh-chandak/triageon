/**
 * The four triage calls the agent and the workflow make.
 *
 * Each one is prompt -> model -> defensive parse -> validated value, and each
 * one fails loudly. The bound failure convention is that a model call which
 * throws, times out or returns empty text becomes an `error` timeline event
 * with code UPSTREAM_FAILED and fails its workflow step: no unit publishes or
 * stores an empty draft, and no unit substitutes placeholder prose for a
 * failed call. That is enforced here, once, so no caller can forget it - every
 * function in this file either returns a usable value or throws
 * `UpstreamFailedError`. There is no third outcome and no fallback text.
 */
import { isSeverity } from "../shared/types.js";
import type { Severity } from "../shared/types.js";
import { ScriptedModelExhaustedError, UpstreamFailedError } from "./errors.js";
import type { TriageModel } from "./model.js";
import { extractJsonObject, readString, readStringArray, tidyOneLine } from "./parse.js";
import { normalizeKeywords } from "../shared/keywords.js";
import {
  classificationPrompt,
  hypothesisPrompt,
  keywordsPrompt,
  statusUpdatePrompt
} from "./prompts.js";
import type { HypothesisInput, StatusUpdateInput, TriagePrompt } from "./prompts.js";

/** Titles are a one-line UI element; longer than this is a paragraph. */
export const MAX_TITLE_LENGTH = 90;

/**
 * Token budgets per call. Classification and keywords are a few words of JSON;
 * the two drafts are a short paragraph. Budgets are small on purpose - a
 * generous `max_tokens` on a model that has decided to write an essay just
 * buys a longer essay to throw away.
 */
const MAX_TOKENS = {
  classify: 192,
  keywords: 192,
  hypothesis: 400,
  update: 320
} as const;

/**
 * Run one prompt and return non-empty text, or throw UPSTREAM_FAILED.
 *
 * `ScriptedModelExhaustedError` is rethrown untouched. It means the code under
 * test called the model more often than the test scripted, which is a bug in
 * the test; converting it to UPSTREAM_FAILED would hand it to the workflow's
 * error path, where it would look like a handled upstream outage and the test
 * would pass.
 */
const callModel = async (
  model: TriageModel,
  prompt: TriagePrompt,
  maxTokens: number,
  what: string
): Promise<string> => {
  let completion: { text: string };
  try {
    completion = await model.complete({
      system: prompt.system,
      user: prompt.user,
      maxTokens
    });
  } catch (cause) {
    if (cause instanceof ScriptedModelExhaustedError) throw cause;
    if (cause instanceof UpstreamFailedError) throw cause;
    throw new UpstreamFailedError(
      `${what} failed: the model call threw (${describe(cause)}).`,
      cause
    );
  }

  const text = typeof completion?.text === "string" ? completion.text.trim() : "";
  if (text === "") {
    throw new UpstreamFailedError(`${what} failed: the model returned empty text.`);
  }
  return text;
};

const describe = (cause: unknown): string =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);

/** Parse the JSON object a prompt asked for, or fail the call. */
const parseJsonOr502 = (text: string, what: string): Record<string, unknown> => {
  const object = extractJsonObject(text);
  if (!object) {
    throw new UpstreamFailedError(
      `${what} failed: no JSON object in the model's reply (${preview(text)}).`
    );
  }
  return object;
};

/** A short, log-safe excerpt of a bad reply, so the error says what went wrong. */
const preview = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 120)}...` : flat;
};

// ---------------------------------------------------------------------------
// 1. Classification
// ---------------------------------------------------------------------------

export type IncidentClassification = { title: string; severity: Severity };

/**
 * A raw report becomes a title and one of the bound severity levels.
 *
 * The severity is checked with `isSeverity` against the bound enum after
 * trimming surrounding whitespace and nothing else. It is deliberately not
 * lowercased, de-hyphenated or mapped: "SEV1", "sev-1", "Critical" and "P1"
 * all fail the call. Coercing them would mean this function sometimes invents
 * a severity the model never actually chose, and severity is what decides
 * whether a human gets woken up.
 */
export const classifyIncident = async (
  model: TriageModel,
  report: string
): Promise<IncidentClassification> => {
  const what = "Incident classification";
  const text = await callModel(
    model,
    classificationPrompt(report),
    MAX_TOKENS.classify,
    what
  );
  const object = parseJsonOr502(text, what);

  const rawTitle = readString(object, "title");
  if (rawTitle === null) {
    throw new UpstreamFailedError(`${what} failed: the reply had no usable "title".`);
  }

  const rawSeverity = object["severity"];
  const severity = typeof rawSeverity === "string" ? rawSeverity.trim() : rawSeverity;
  if (!isSeverity(severity)) {
    throw new UpstreamFailedError(
      `${what} failed: "severity" was ${JSON.stringify(rawSeverity)}, ` +
        `which is not one of the bound levels.`
    );
  }

  return { title: tidyOneLine(rawTitle, MAX_TITLE_LENGTH), severity };
};

// ---------------------------------------------------------------------------
// 2. Recall keywords
// ---------------------------------------------------------------------------

/**
 * A raw report becomes the lowercase space-separated string that
 * `incident_memories.keywords` holds and recall matches with LIKE.
 *
 * An extraction that normalises down to nothing - every word generic, or the
 * model answered with an empty list - is a failed call, not an empty keyword
 * string. A memory stored with no keywords can never be recalled, so it is
 * worse than no memory: it is a row that looks like working recall.
 */
export const extractRecallKeywords = async (
  model: TriageModel,
  report: string
): Promise<string> => {
  const what = "Keyword extraction";
  const text = await callModel(model, keywordsPrompt(report), MAX_TOKENS.keywords, what);
  const object = parseJsonOr502(text, what);

  const words = readStringArray(object, "keywords");
  if (words === null) {
    throw new UpstreamFailedError(
      `${what} failed: the reply had no "keywords" array (${preview(text)}).`
    );
  }

  const keywords = normalizeKeywords(words);
  if (keywords === "") {
    throw new UpstreamFailedError(
      `${what} failed: nothing distinctive survived normalisation of ` +
        `${JSON.stringify(words)}.`
    );
  }
  return keywords;
};

// ---------------------------------------------------------------------------
// 3. Hypothesis
// ---------------------------------------------------------------------------

/** The report, its signals and any recalled incidents become a likely cause. */
export const draftHypothesis = async (
  model: TriageModel,
  input: HypothesisInput
): Promise<string> => {
  const what = "Hypothesis drafting";
  const text = await callModel(
    model,
    hypothesisPrompt(input),
    MAX_TOKENS.hypothesis,
    what
  );
  const object = parseJsonOr502(text, what);

  const hypothesis = readString(object, "hypothesis");
  if (hypothesis === null) {
    throw new UpstreamFailedError(
      `${what} failed: the reply had no usable "hypothesis" (${preview(text)}).`
    );
  }
  return hypothesis;
};

// ---------------------------------------------------------------------------
// 4. Customer-facing status update
// ---------------------------------------------------------------------------

/**
 * The draft a human approves or rejects at the await-approval gate.
 *
 * This is the call the bound failure convention exists for: a blank or
 * invented status update is the one output of this system that a customer
 * could read. An unusable reply throws rather than returning "" so the
 * draft-update step fails and the gate never offers an empty draft for
 * approval.
 */
export const draftStatusUpdate = async (
  model: TriageModel,
  input: StatusUpdateInput
): Promise<string> => {
  const what = "Status update drafting";
  const text = await callModel(
    model,
    statusUpdatePrompt(input),
    MAX_TOKENS.update,
    what
  );
  const object = parseJsonOr502(text, what);

  const update = readString(object, "update");
  if (update === null) {
    throw new UpstreamFailedError(
      `${what} failed: the reply had no usable "update" (${preview(text)}).`
    );
  }
  return update;
};

// Re-exported so a caller needs one import to build a call and type its input.
export type { HypothesisInput, StatusUpdateInput };
