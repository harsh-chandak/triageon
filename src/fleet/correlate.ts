/**
 * The correlation rule, and the sentence the commander writes about it.
 *
 * Everything in this file is pure: no storage, no `agents` import, no model.
 * That is deliberate twice over.
 *
 *   1. The rule is the part a reviewer will argue with, so it has to be
 *      readable on its own and testable without booting a Durable Object.
 *   2. The commander spends no neurons. A correlation a model invented cannot
 *      be explained to the person being paged at 03:00, and it would cost an
 *      inference on every incident that opens. Two clauses of arithmetic are
 *      auditable, free, and good enough to show the coordination - which is
 *      the part being demonstrated.
 *
 * The keyword tokens come from src/shared/keywords.ts and from nowhere else.
 * Writing a keyword and matching a keyword are the same decision: when this
 * repo had two keyword modules, memory stored "api.example.com" while recall
 * tokenised the same text into "api", "example", "com", and nothing failed -
 * recall just quietly never matched. Correlation matching on its own tokenizer
 * would reintroduce exactly that bug one layer up.
 */
import { keywordTokens } from "../shared/keywords.js";
import type { CorrelationVerdict, IncidentStatus } from "../shared/types.js";

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

/**
 * Two incidents correlate only if they opened this close together. Inclusive:
 * exactly fifteen minutes apart is inside the window, because a half-open
 * bound on a human-facing threshold is a coin flip nobody can predict from the
 * sentence "within 15 minutes".
 */
export const CORRELATION_WINDOW_MS = 15 * 60 * 1000;

/**
 * How many keywords two incidents must share. One is not enough: a single
 * shared term is how every checkout incident ever correlates with every other
 * checkout incident. Two is the smallest threshold that needs the two reports
 * to agree about more than their subject.
 */
export const MIN_SHARED_KEYWORDS = 2;

/** Stated in the note, derived from the window so the two cannot drift. */
const WINDOW_MINUTES = CORRELATION_WINDOW_MS / 60_000;

/**
 * An incident is still the fleet's business in one of these. Terminal
 * incidents (`published`, `rejected`, `failed`) leave the open set: the
 * commander correlates what is happening, not what happened.
 *
 * Spread into individual placeholders at every call site in the store, because
 * the `sql` tag binds values positionally and cannot bind a list.
 */
export const OPEN_STATUSES = [
  "new",
  "triaging",
  "awaiting_approval"
] as const satisfies readonly IncidentStatus[];

export const isOpenStatus = (status: IncidentStatus): boolean =>
  (OPEN_STATUSES as readonly IncidentStatus[]).includes(status);

/** The minimum a candidate must carry for the rule to judge it. */
export type CorrelationCandidate = {
  incidentId: string;
  room: string;
  /** The bound space-separated keywords string. */
  keywords: string;
  /** Epoch milliseconds. */
  openedAt: number;
};

/**
 * The keywords two incidents have in common, in the order the first one listed
 * them.
 *
 * Both sides go through `keywordTokens`, which is defined as
 * normalise-then-split. That is what guarantees the property this depends on:
 * a string produced by `normalizeKeywords` tokenises back to exactly itself,
 * so a stored keywords column and a raw report are compared on the same terms.
 * `keywordTokens` already dedupes, so no second pass is needed here.
 */
export const sharedKeywords = (
  left: string | readonly string[],
  right: string | readonly string[]
): string[] => {
  const rightTokens = new Set(keywordTokens(right));
  return keywordTokens(left).filter((token) => rightTokens.has(token));
};

/** Clause two of the rule, on its own so a test can pin the boundary. */
export const withinWindow = (openedAtA: number, openedAtB: number): boolean =>
  Math.abs(openedAtA - openedAtB) <= CORRELATION_WINDOW_MS;

/**
 * Both clauses. Deterministic and symmetric: `correlates(a, b)` and
 * `correlates(b, a)` are the same answer, which is what makes the grouping
 * independent of the order reports arrive in.
 */
export const correlates = (
  a: CorrelationCandidate,
  b: CorrelationCandidate
): boolean =>
  a.incidentId !== b.incidentId &&
  withinWindow(a.openedAt, b.openedAt) &&
  sharedKeywords(a.keywords, b.keywords).length >= MIN_SHARED_KEYWORDS;

/**
 * The incident that opened first is the parent.
 *
 * Ties break on the id, which is not arbitrary: the bound id format is `inc_`
 * plus base36 epoch milliseconds, so ids sort lexicographically by creation
 * time. Two incidents minted in the same millisecond therefore still get a
 * stable, meaningful order rather than whichever report the commander happened
 * to receive first.
 */
export const earlierOf = (
  a: CorrelationCandidate,
  b: CorrelationCandidate
): CorrelationCandidate => {
  if (a.openedAt !== b.openedAt) return a.openedAt < b.openedAt ? a : b;
  return a.incidentId <= b.incidentId ? a : b;
};

/** The parent of a whole group: the earliest-opened member of it. */
export const parentOf = (
  group: readonly CorrelationCandidate[]
): CorrelationCandidate | undefined =>
  group.reduce<CorrelationCandidate | undefined>(
    (best, next) => (best === undefined ? next : earlierOf(best, next)),
    undefined
  );

// ---------------------------------------------------------------------------
// The note
// ---------------------------------------------------------------------------

/**
 * Every commander sentence starts with this, so that a human reading one room's
 * timeline can tell at a glance which lines came from the room's own agent and
 * which came from the layer above it.
 */
export const COMMANDER_PREFIX = "Incident commander: ";

/**
 * Small numbers read better as words inside a sentence, and the threshold is
 * still derived from `MIN_SHARED_KEYWORDS` rather than typed into the string -
 * raising the threshold rewrites the note by itself.
 */
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five"] as const;
const spelled = (n: number): string => NUMBER_WORDS[n] ?? String(n);

/** One related incident, as the note names it. */
export type CorrelationMatch = {
  incidentId: string;
  room: string;
  /** The keywords this match actually shared with the reporting incident. */
  shared: string[];
};

/**
 * The correlated sentence.
 *
 * It states the evidence, not just the verdict: which incidents, in which
 * rooms, on which keywords, and both clauses of the rule that were satisfied.
 * A reviewer can re-derive the decision from the timeline alone, and the
 * person being paged learns the one thing they need - that this is not their
 * outage alone, and which incident is the one to follow.
 *
 * Counts and plurals come from the data, so no number in here can go stale.
 */
export const correlatedNote = (
  parentId: string,
  reportingIncidentId: string,
  matches: readonly CorrelationMatch[]
): string => {
  const count =
    matches.length === 1
      ? "1 other open incident"
      : `${matches.length} other open incidents`;
  const named = matches
    .map(
      (match) =>
        `${match.incidentId} in ${match.room} (shared keywords: ${match.shared.join(", ")})`
    )
    .join(", ");
  const windowClause =
    matches.length === 1
      ? `which opened inside ${WINDOW_MINUTES} minutes of this one`
      : `each opened inside ${WINDOW_MINUTES} minutes of this one`;
  const parentClause =
    parentId === reportingIncidentId
      ? "this incident opened first, so it is the parent of the group"
      : `${parentId} opened first, so it is the parent of the group`;
  return `${COMMANDER_PREFIX}correlated with ${count} - ${named} - ${windowClause}; ${parentClause}.`;
};

/**
 * The independent sentence. It names the rule that did not fire rather than
 * saying only "no correlation", because "nothing matched" and "nothing was
 * checked" look identical in a timeline otherwise - and the second of those is
 * the `unavailable` outcome, which is a different thing entirely.
 */
export const independentNote = (): string =>
  `${COMMANDER_PREFIX}no other open incident shares ${spelled(
    MIN_SHARED_KEYWORDS
  )} or more keywords with this one inside ${WINDOW_MINUTES} minutes.`;

/**
 * The sentence for the second report a room sends: the incident reached a
 * terminal status and is no longer something later incidents can correlate
 * with.
 */
export const closedNote = (incidentId: string, status: IncidentStatus): string =>
  `${COMMANDER_PREFIX}${incidentId} reached ${status} and has left the open set.`;

/**
 * The sentence for the third bound outcome, `unavailable`.
 *
 * It lives here, with the other two, even though the commander itself can
 * never write it - by then the commander is the thing that is unreachable. The
 * room agent records it. Keeping the wording in this module is what stops the
 * caller inventing a fourth voice, and the outcome has to be visible in the
 * timeline as a thing that did not happen rather than silently reading like
 * "no correlation found".
 */
export const unavailableNote = (): string =>
  `${COMMANDER_PREFIX}unreachable, so no correlation was attempted for this incident.`;

export const independentVerdict = (): CorrelationVerdict => ({
  correlated: false,
  relatedIncidentIds: [],
  note: independentNote()
});

/** For the room agent to record when the commander could not be reached. */
export const unavailableVerdict = (): CorrelationVerdict => ({
  correlated: false,
  relatedIncidentIds: [],
  note: unavailableNote()
});

export const closedVerdict = (
  incidentId: string,
  status: IncidentStatus
): CorrelationVerdict => ({
  correlated: false,
  relatedIncidentIds: [],
  note: closedNote(incidentId, status)
});
