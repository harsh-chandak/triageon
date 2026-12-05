/**
 * The fleet unit's public surface.
 *
 * src/index.ts exports the Durable Object class from here, the room agent calls
 * `reportIncident` on its stub, and the `/api/fleet` route calls
 * `getFleetView`. Everything else in this folder is the unit's own business.
 */
export { COMMANDER_INSTANCE_NAME, IncidentCommander } from "./incident-commander.js";
export {
  CORRELATION_WINDOW_MS,
  MIN_SHARED_KEYWORDS,
  OPEN_STATUSES,
  closedVerdict,
  correlates,
  independentVerdict,
  sharedKeywords,
  unavailableNote,
  unavailableVerdict,
  withinWindow
} from "./correlate.js";
export type { CorrelationCandidate, CorrelationMatch } from "./correlate.js";
export {
  FLEET_SCHEMA_STATEMENTS,
  FLEET_TABLES,
  createFleetTables,
  fleetView,
  openIncidents,
  recordReport
} from "./store.js";
export type {
  FleetCorrelationLink,
  FleetIncidentSummary,
  FleetRoomSummary,
  FleetView
} from "./store.js";
