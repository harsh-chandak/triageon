/**
 * The escalation policy for an incident parked at the human approval gate.
 *
 * Why there is a policy here at all. The gate exists so that nothing reaches a
 * status page without a human reading it first, and that is worth keeping. But
 * it buys that safety by adding a step that can simply not happen. A gate
 * nobody answers is its own kind of outage, and a quieter one than a bad
 * publish: the workflow is paused rather than failed, the incident is
 * "in progress" rather than stuck, every dashboard is green, and the customers
 * who cannot check out are the only ones who know. Nothing in the system
 * notices, because from the inside waiting looks exactly like working. So
 * waiting has to cost something, and what it costs here is severity - the one
 * field in this app that decides who gets woken up.
 *
 * Why it is capped. Escalation is a way to find a human, not a way to punish
 * one. Two steps take the worst case (sev3) to sev1, which is as loud as this
 * app can be; past that there is nothing left to raise and a timer that keeps
 * firing is just an incident paging a rota forever about a decision nobody is
 * coming to make. Pager fatigue is the failure this cap prevents, and it is a
 * real one: an alert that cannot be made louder and will not stop is an alert
 * people learn to mute, which costs more than the incident did.
 *
 * Why these functions are pure. The decision is a function of four values -
 * status, severity, how long the gate has gone unanswered, and how many
 * escalations have already been handed out - and of nothing else. No clock
 * read, no storage, no agent import. That is not tidiness: the policy decides
 * whether a person is woken at 3am, so every combination of those four values
 * has to be checkable, and a function that reads `Date.now()` internally can
 * only be tested at the times the test happens to run. `Date.now()` is the
 * caller's job. The result is that the ten-minute boundary, the ladder and the
 * cap are all exhaustively tested rather than sampled.
 */

import {
  SEVERITIES,
  type IncidentStatus,
  type Severity
} from "../shared/types.js";

/**
 * How long the gate may go unanswered before each escalation.
 *
 * Ten minutes is the bound value. It is long enough that an on-call human who
 * is reading the draft is not escalated mid-read, and short enough that a gate
 * left open through a coffee break still gets noticed.
 */
export const ESCALATION_INTERVAL_MS = 10 * 60 * 1000;

/** Past this many escalations the policy stops raising severity. See the cap note above. */
export const MAX_ESCALATIONS = 2;

/** The one status an escalation watch is alive for. Any other status ends it. */
export const WATCHED_STATUS: IncidentStatus = "awaiting_approval";

/**
 * Is the boundary inclusive? Yes: at exactly `ESCALATION_INTERVAL_MS` the
 * incident escalates.
 *
 * This is not arbitrary. The caller's schedule is set to fire *at* the ten
 * minute mark, so the tick the policy exists to serve is the one that lands
 * exactly on the boundary. An exclusive comparison would make that tick decide
 * to keep waiting and hand the escalation to a later one - the incident would
 * sit at the gate for a second interval having already earned the first
 * escalation, and the bound promise that ten minutes escalates would be a lie
 * by one tick. Exported as a named constant so the question is answered in the
 * source and not only in the test.
 */
export const BOUNDARY_IS_INCLUSIVE = true;

/**
 * What the caller must tell the policy, and all it may tell it.
 *
 * An object rather than four positional arguments because two of the four are
 * numbers sitting next to each other: `decide(status, severity, 600000, 2)`
 * and `decide(status, severity, 2, 600000)` both typecheck, and only one of
 * them is right. Named fields make that mistake impossible instead of merely
 * unlikely.
 */
export type EscalationInput = {
  /** The incident's status right now, read from the row, not remembered. */
  status: IncidentStatus;
  /** The incident's severity right now - the rung the ladder is climbed from. */
  severity: Severity;
  /**
   * Milliseconds the incident has been in `awaiting_approval`, measured from
   * the moment it entered - never reset on escalation.
   *
   * Measuring from entry rather than from the last escalation is deliberate.
   * It means the caller stores one timestamp that never changes (the status
   * change it already writes) plus a counter, and it means a tick that arrives
   * late - a Durable Object evicted, a restart, a schedule that fired long
   * after its delay - still sees the full debt rather than silently forgiving
   * the time it was asleep. Escalation *n* is earned at *n* x the interval.
   */
  elapsedMs: number;
  /** How many escalations this incident has already received. Starts at 0. */
  escalations: number;
};

/**
 * What the caller does next. Exactly one of three instructions.
 *
 * Discriminated on a string `action` on purpose: "stop watching" and "wait
 * longer" are opposite instructions to a scheduler, and the usual shapes for
 * this - a nullable return, a boolean, an optional severity - make the two
 * share a falsy value, so the bug where a cancelled watch is read as "nothing
 * to do yet, keep the timer" is a typo away. Here neither is falsy, and a
 * `switch` on `action` that misses a case is a type error.
 */
export type EscalationDecision =
  | {
      /** Raise the severity to `nextSeverity`, record it, and keep watching. */
      action: "escalate";
      /** One rung up. Never equal to the severity passed in. */
      nextSeverity: Severity;
      /** Which escalation this is, 1-based. Never above MAX_ESCALATIONS. */
      escalationNumber: number;
      /** One sentence, fit for the `approval_decision` event this produces. */
      reason: string;
    }
  | {
      /** Do nothing and look again. The watch stays alive. */
      action: "wait";
      /**
       * Milliseconds until the next escalation is earned, always > 0.
       *
       * `this.schedule()` takes *seconds*, so the caller divides - and should
       * round up, because a timer that fires a few milliseconds early would
       * read as "wait" a second time and push the escalation a whole tick out.
       */
      checkAgainInMs: number;
      reason: string;
    }
  | {
      /**
       * Cancel the schedule. Nothing this policy can ever decide will change,
       * so a live timer from here on is pure cost.
       */
      action: "stop";
      reason: string;
    };

/**
 * One rung up the severity ladder, or `undefined` at the top.
 *
 * Derived from `SEVERITIES` rather than from a ladder written out here, because
 * a second copy of the order is a second thing to get wrong. `SEVERITIES` is
 * ordered most severe first, so escalating means moving towards index 0 and
 * "sev1 never escalates further" is "the first element has nothing above it".
 * That ordering is an assumption about an enum this unit does not own, so the
 * test suite asserts it: if someone reorders `SEVERITIES`, this unit's tests
 * fail rather than this function quietly escalating downwards.
 */
export const higherSeverity = (severity: Severity): Severity | undefined =>
  SEVERITIES[SEVERITIES.indexOf(severity) - 1];

/**
 * How many escalations a given dwell time has earned, ignoring the cap and the
 * ladder. Pure arithmetic, kept separate so the clock half of the policy can be
 * tested apart from the limits half.
 */
export const escalationsEarned = (elapsedMs: number): number =>
  Math.floor(sanitizeElapsed(elapsedMs) / ESCALATION_INTERVAL_MS);

/**
 * Decide what to do with an incident at the approval gate.
 *
 * Total: every combination of the four inputs returns one of the three
 * instructions, including combinations a correct caller cannot produce - a
 * negative elapsed time from a clock that went backwards, an escalation count
 * ahead of what the clock has earned, a tick that fires twice on one boundary.
 * A bad clock is never read as a reason to escalate, and a count that runs
 * ahead of the clock is waited out rather than retroactively undone; see
 * `sanitizeCount` for the one direction that is deliberately not conservative,
 * and why.
 */
export const decideEscalation = (input: EscalationInput): EscalationDecision => {
  const { status, severity } = input;
  const elapsedMs = sanitizeElapsed(input.elapsedMs);
  const escalations = sanitizeCount(input.escalations);

  // Checked first, and before anything about time: leaving the gate ends the
  // watch outright. An approved incident is being published and a rejected one
  // is closed; either way a timer that fires afterwards would escalate an
  // incident nobody is waiting on, which is the bug the bound decision's
  // "cancelled the moment the incident leaves awaiting_approval" prevents.
  if (status !== WATCHED_STATUS) {
    return {
      action: "stop",
      reason: `Incident is ${status}, no longer ${WATCHED_STATUS}; the escalation watch is cancelled.`
    };
  }

  // The cap is checked before the ladder because when both apply it is the more
  // informative of the two: it says the policy stopped, not that the scale ran
  // out. Whoever reads the timeline later should see that a decision was made.
  if (escalations >= MAX_ESCALATIONS) {
    return {
      action: "stop",
      reason: `Already escalated ${escalations} time${escalations === 1 ? "" : "s"}, the maximum of ${MAX_ESCALATIONS}; the gate is still unanswered but escalating further would only page a rota that is already paged.`
    };
  }

  const next = higherSeverity(severity);
  if (!next) {
    return {
      action: "stop",
      reason: `Severity is already ${severity}, the loudest this app has; there is no level above it to escalate to.`
    };
  }

  // Note the strict `>`: an escalation is owed only when the clock has earned
  // more than has been handed out. Equality means this tick's escalation has
  // already been applied, which is what a schedule that fires twice for one
  // boundary looks like - and the second fire must not escalate again.
  const earned = escalationsEarned(elapsedMs);
  if (earned > escalations) {
    const escalationNumber = escalations + 1;
    return {
      action: "escalate",
      nextSeverity: next,
      escalationNumber,
      reason: `No approval after ${wholeMinutes(elapsedMs)} minutes at the gate; escalating ${severity} to ${next} (escalation ${escalationNumber} of ${reachableEscalations(severity, escalations)}).`
    };
  }

  // Still owed nothing. `checkAgainInMs` is the time to the next boundary the
  // count has not yet been paid for, so an escalation count that runs ahead of
  // the clock waits the count out instead of being retroactively undone.
  const dueAt = (escalations + 1) * ESCALATION_INTERVAL_MS;
  const checkAgainInMs = dueAt - elapsedMs;
  return {
    action: "wait",
    checkAgainInMs,
    reason: `${wholeMinutes(elapsedMs)} minutes at the gate without an answer; the next escalation is due in ${ceilMinutes(checkAgainInMs)} minute${ceilMinutes(checkAgainInMs) === 1 ? "" : "s"}.`
  };
};

/**
 * How many escalations this incident can actually receive in total, counting
 * the ones it has already had.
 *
 * Not `MAX_ESCALATIONS`. The counter cap and the severity ceiling are two
 * different limits and the smaller one wins, which for anything opened at the
 * second-loudest severity is the ceiling: one rung up is the top, so the cap
 * of two is unreachable. Printing it anyway produced "escalation 1 of 2" on an
 * incident that would never see a second - a promise the ladder cannot keep,
 * made in the one sentence an on-call reads at 3am to decide whether it is
 * worth waiting for the next one. `SEVERITIES` is ordered most severe first,
 * so the number of rungs above a severity is simply its index.
 */
export const reachableEscalations = (
  severity: Severity,
  alreadyEscalated: number
): number =>
  alreadyEscalated +
  Math.min(MAX_ESCALATIONS - alreadyEscalated, SEVERITIES.indexOf(severity));

// ---------------------------------------------------------------------------
// Input hygiene
// ---------------------------------------------------------------------------

/**
 * A dwell time that is negative, NaN or infinite is a broken clock or a broken
 * caller, not a reason to escalate. Folding it to 0 makes the policy total and
 * keeps `checkAgainInMs` a finite positive number, which matters because the
 * caller turns it into a schedule delay: `NaN` seconds is a schedule that never
 * fires, which would silently disable the watch this module exists to drive.
 */
const sanitizeElapsed = (elapsedMs: number): number =>
  Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;

/**
 * The counter is an integer and never negative, and a bad one folds to 0.
 *
 * That is the opposite direction from the clock above - a bad count can produce
 * an escalation - and it is still the safer choice. Reading a broken counter as
 * "already at the cap" would cancel the watch and hide an unanswered gate,
 * which is the outage this module exists to catch; reading it as 0 escalates at
 * worst twice more, because the ladder stops at sev1 whatever the counter says.
 * The severity ceiling, not the counter, is the real backstop.
 */
const sanitizeCount = (escalations: number): number =>
  Number.isFinite(escalations) && escalations > 0 ? Math.floor(escalations) : 0;

const wholeMinutes = (ms: number): number => Math.floor(ms / 60_000);

const ceilMinutes = (ms: number): number => Math.ceil(ms / 60_000);
