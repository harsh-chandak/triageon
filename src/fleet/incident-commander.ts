/**
 * IncidentCommander - the Durable Object above the rooms.
 *
 * One instance, addressed by the literal `COMMANDER_INSTANCE_NAME`. Every room
 * reports to the same instance, because correlation between two rooms is
 * impossible if each room talks to a different commander; the name is
 * therefore a constant and never a parameter.
 *
 * WHY THIS IS NOT A DEPENDENCY OF A ROOM'S TRIAGE
 *
 * This is the one design point worth reading the file for. A room reports to
 * the commander twice per incident - once when it opens, once when it reaches
 * a terminal status - and both reports are fire-and-forget from the room's
 * point of view. If this object is overloaded, mid-deploy, or simply gone, the
 * room records a timeline error and carries on triaging.
 *
 * It has to be that way round. There is exactly one commander and there are
 * many rooms, so making a room's triage wait on it would put every room behind
 * a single Durable Object: one agent's bad day would become every agent's bad
 * day, which is the precise opposite of what a supervisor is for. A
 * correlation is a useful thing to know at 03:00; it is never worth delaying
 * the incident it is about. That is also why `unavailable` is a first-class
 * correlation outcome rather than an error - the commander being unreachable
 * must show up in the timeline as something that did not happen, instead of
 * looking like "nothing correlated".
 *
 * The flip side is that the commander cannot go and look. A Durable Object
 * cannot query another Durable Object's storage, so this object knows only
 * what it has been told, and src/fleet/store.ts is its own copy of that.
 *
 * No inference happens here at all. The rule is arithmetic (src/fleet/
 * correlate.ts) and the sentence it writes is string assembly, so a correlation
 * costs no neurons and reads identically on every run. There is no reference to
 * `env.AI` anywhere in this unit.
 *
 * No `setState()`, for the same reason IncidentAgent avoids it: the bound
 * server-to-client frame set is exactly five types, and setState would put the
 * SDK's own `cf_agent_state` frame on the wire for a UI reducer that is
 * exhaustive over those five. Everything durable lives in SQLite.
 */
import { Agent } from "agents";
import { createFleetTables, fleetView, recordReport } from "./store.js";
import type { FleetView } from "./store.js";
import type { CorrelationVerdict, FleetReport, SqlTag } from "../shared/types.js";

/**
 * The single instance every room addresses. Exported so the room agent and the
 * `/api/fleet` route use one literal rather than two string constants that can
 * drift apart - two commanders would correlate nothing, and nothing would fail.
 */
export const COMMANDER_INSTANCE_NAME = "global";

export class IncidentCommander extends Agent<Env> {
  /**
   * `this.sql` is a prototype method that reads `this.ctx`, so handing the
   * bare reference to the store would call it with no receiver. Bound once
   * here rather than at every call site - the same pattern IncidentAgent uses.
   */
  private readonly db: SqlTag = this.sql.bind(this) as SqlTag;

  /** The commander's tables. Idempotent; the SDK owns its own `cf_agents_*`. */
  override onStart(): void {
    createFleetTables(this.db);
  }

  /**
   * A room reporting an incident, either at open or at its terminal status.
   * Public and async, so it is callable over RPC from the room's Durable
   * Object stub; that is the whole inbound surface.
   *
   * Returns the verdict rather than broadcasting it, because the room owns its
   * own timeline: the commander never writes into another object's storage,
   * and could not if it wanted to.
   */
  async reportIncident(report: FleetReport): Promise<CorrelationVerdict> {
    return recordReport(this.db, report, Date.now());
  }

  /**
   * What `GET /api/fleet` answers with: the open incidents across every room,
   * the rooms themselves, and the correlations drawn between them.
   *
   * Read-only, so it is safe to call from a retried Workflow step or a page
   * refresh loop.
   */
  async getFleetView(): Promise<FleetView> {
    return fleetView(this.db, Date.now());
  }
}
