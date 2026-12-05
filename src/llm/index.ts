/**
 * The llm unit's public surface.
 *
 * `IncidentAgent` and `TriageWorkflow` import from here and never reach past
 * it: everything below is either the provider seam or one of the four triage
 * calls. In particular nothing outside this directory touches `env.AI` - the
 * only legitimate way to get a model is `workersAiModel(env.AI)` in
 * production wiring, or `scriptedModel([...])` in a test.
 */
export {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL_ID,
  DEFAULT_TIMEOUT_MS,
  scriptedModel,
  workersAiModel
} from "./model.js";
export type {
  Completion,
  CompletionRequest,
  ScriptedModel,
  ScriptedReply,
  TriageModel,
  WorkersAiModelOptions
} from "./model.js";

export { ScriptedModelExhaustedError, UpstreamFailedError, isUpstreamFailed } from "./errors.js";

export {
  classifyIncident,
  draftHypothesis,
  draftStatusUpdate,
  extractRecallKeywords,
  MAX_TITLE_LENGTH
} from "./triage.js";
export type { IncidentClassification } from "./triage.js";

export {
  classificationPrompt,
  hypothesisPrompt,
  keywordsPrompt,
  statusUpdatePrompt
} from "./prompts.js";
export type { HypothesisInput, StatusUpdateInput, TriagePrompt } from "./prompts.js";

// Keyword handling is shared, not owned here: writing a keyword and matching a
// keyword are one decision, so one module holds both (see src/shared/keywords.ts).
export { MAX_KEYWORDS, isNormalizedKeywords, normalizeKeywords } from "../shared/keywords.js";
