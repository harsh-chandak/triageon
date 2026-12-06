/**
 * The escalation unit's public surface.
 *
 * Everything here is pure. There is no clock read, no storage access and no
 * import from the agent anywhere below this barrel, which is what lets the
 * scheduled callback that drives the approval gate be reasoned about - and
 * tested - without a Durable Object, a timer or a fixed system time.
 *
 * The caller (IncidentAgent's scheduled callback) supplies the four inputs,
 * reads the `action`, and owns every effect: the severity write, the
 * `approval_decision` event, and arming or cancelling the schedule.
 */
export {
  BOUNDARY_IS_INCLUSIVE,
  ESCALATION_INTERVAL_MS,
  MAX_ESCALATIONS,
  WATCHED_STATUS,
  decideEscalation,
  escalationsEarned,
  higherSeverity,
  reachableEscalations
} from "./policy.js";
export type { EscalationDecision, EscalationInput } from "./policy.js";
