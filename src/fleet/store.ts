/**
 * The commander's own database, and the one function that decides a report.
 *
 * Every export takes the Agent's `this.sql` tagged template as its first
 * parameter, exactly like src/memory/store.ts, and nothing here reads `this`,
 * imports the `agents` package or closes over an Agent instance. That is what
 * lets the whole of the commander's behaviour - the upsert, the window
 * arithmetic, the parent choice, the view - be tested against real SQLite
 * without the Durable Object class having to be reachable yet.
 *
 * `sql` is synchronous: it returns an array, not a promise, because the
 * Durable Object's SQLite lives in the same thread as the isolate. Nothing in
 * this file is async.
 *
 * WHY THE COMMANDER KEEPS ITS OWN COPY OF EVERY ROOM'S INCIDENTS
 *
 * A Durable Object cannot query another Durable Object's storage. There is no
 * join across instances and there is no shared database: each room's incidents
 * live in that room's SQLite and are reachable only through that room's code.
 * So the commander is told, rather than asking - the room reports once when an
 * incident opens and once when it ends, and these tables are the commander's
 * own record of what it was told. That is not duplication for speed, it is the
 * only shape the platform allows.
 */
import {
  MIN_SHARED_KEYWORDS,
  OPEN_STATUSES,
  closedVerdict,
  correlatedNote,
  earlierOf,
  independentVerdict,
  isOpenStatus,
  parentOf,
  sharedKeywords,
  withinWindow
} from "./correlate.js";
import type { CorrelationCandidate, CorrelationMatch } from "./correlate.js";
import { normalizeKeywords } from "../shared/keywords.js";
import type {
  CorrelationVerdict,
  FleetReport,
  IncidentStatus,
  Severity,
  SqlTag
} from "../shared/types.js";

// ---------------------------------------------------------------------------
// What the fleet view returns
// ---------------------------------------------------------------------------

/**
 * One open incident, as the fleet view lists it.
 *
 * `keywords` is included on purpose: it is the evidence behind every
 * correlation below it, so a reviewer (or the on-call) can check the
 * commander's arithmetic from the response instead of taking it on trust.
 */
export type FleetIncidentSummary = {
  incidentId: string;
  room: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  keywords: string;
  /** Epoch milliseconds, per the bound timestamp convention. */
  openedAt: number;
};

/**
 * One correlation the commander drew, as a pair.
 *
 * Pairwise rather than as a group, because a pair is what the rule actually
 * decides; a group is a derived view of several pairs. Storing groups would
 * mean rewriting a row every time a fourth room joined the same event.
 */
export type FleetCorrelationLink = {
  /** The incident that opened first. */
  parentId: string;
  childId: string;
  /** The keywords the two shared when the correlation was drawn. */
  sharedKeywords: string[];
  drawnAt: number;
};

export type FleetRoomSummary = { room: string; openIncidents: number };

/** The body of `GET /api/fleet`. */
export type FleetView = {
  /** Epoch milliseconds. */
  generatedAt: number;
  /** Every room with at least one open incident, by room name. */
  rooms: FleetRoomSummary[];
  /** Every open incident across every room, earliest first. */
  openIncidents: FleetIncidentSummary[];
  /** Correlations between incidents that are both still open. */
  correlations: FleetCorrelationLink[];
};

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * The commander's tables.
 *
 * `fleet_incidents.opened_at` is epoch milliseconds, and the fifteen-minute
 * window is arithmetic on this column - which is the whole reason the bound
 * timestamp convention exists. An ISO string would sort and subtract wrongly
 * and look right while doing it.
 *
 * `fleet_incidents.keywords` is the same lowercase space-separated format as
 * `incident_memories.keywords`, so one keyword module serves recall and
 * correlation both and the two cannot drift.
 */
export const FLEET_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS fleet_incidents (
     incident_id TEXT    PRIMARY KEY NOT NULL,
     room        TEXT    NOT NULL,
     title       TEXT    NOT NULL,
     severity    TEXT    NOT NULL,
     status      TEXT    NOT NULL,
     keywords    TEXT    NOT NULL,
     opened_at   INTEGER NOT NULL
   )`,

  // The open set is read on every report and on every fleet view, and it is
  // always filtered by status and ordered by opened_at.
  `CREATE INDEX IF NOT EXISTS idx_fleet_incidents_open
     ON fleet_incidents (status, opened_at)`,

  // The pair is the primary key, so a room that reports the same incident
  // twice redraws the correlation instead of accumulating duplicates of it.
  `CREATE TABLE IF NOT EXISTS fleet_correlations (
     parent_id  TEXT    NOT NULL,
     child_id   TEXT    NOT NULL,
     keywords   TEXT    NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (parent_id, child_id)
   )`
];

export const FLEET_TABLES = {
  incidents: "fleet_incidents",
  correlations: "fleet_correlations"
} as const;

/**
 * A DDL statement cannot be a bound parameter, so the one place that needs a
 * hand-built template literal is confined to this helper. `sql` only ever
 * reads `strings` as an iterable of literal chunks.
 *
 * There is nothing interpolated here and nothing user-supplied can reach it:
 * the only argument is a constant from this module. Every other query in this
 * file is a real tagged template with real placeholders.
 */
const execLiteral = (sql: SqlTag, statement: string): void => {
  const chunks = [statement];
  sql(Object.assign(chunks, { raw: chunks }) as unknown as TemplateStringsArray);
};

/** Idempotent; called from `onStart()` on every Durable Object start. */
export const createFleetTables = (sql: SqlTag): void => {
  for (const statement of FLEET_SCHEMA_STATEMENTS) execLiteral(sql, statement);
};

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

type FleetIncidentDbRow = {
  incident_id: string;
  room: string;
  title: string;
  severity: string;
  status: string;
  keywords: string;
  opened_at: number;
};

type FleetCorrelationDbRow = {
  parent_id: string;
  child_id: string;
  keywords: string;
  created_at: number;
};

const toSummary = (row: FleetIncidentDbRow): FleetIncidentSummary => ({
  incidentId: row.incident_id,
  room: row.room,
  title: row.title,
  severity: row.severity as Severity,
  status: row.status as IncidentStatus,
  keywords: row.keywords,
  openedAt: row.opened_at
});

const toLink = (row: FleetCorrelationDbRow): FleetCorrelationLink => ({
  parentId: row.parent_id,
  childId: row.child_id,
  sharedKeywords: row.keywords.split(" ").filter(Boolean),
  drawnAt: row.created_at
});

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Every open incident, earliest first.
 *
 * The three bound non-terminal statuses are spread into three placeholders
 * because the `sql` tag binds values positionally and has no way to bind a
 * list. Indexing a readonly tuple is checked, so dropping a status from
 * OPEN_STATUSES is a type error here rather than a silently narrower query.
 */
export const openIncidents = (sql: SqlTag): FleetIncidentSummary[] =>
  sql<FleetIncidentDbRow>`
    SELECT incident_id, room, title, severity, status, keywords, opened_at
    FROM fleet_incidents
    WHERE status IN (${OPEN_STATUSES[0]}, ${OPEN_STATUSES[1]}, ${OPEN_STATUSES[2]})
    ORDER BY opened_at, incident_id`.map(toSummary);

export const getFleetIncident = (
  sql: SqlTag,
  incidentId: string
): FleetIncidentSummary | undefined => {
  const rows = sql<FleetIncidentDbRow>`
    SELECT incident_id, room, title, severity, status, keywords, opened_at
    FROM fleet_incidents
    WHERE incident_id = ${incidentId}`;
  const row = rows[0];
  return row === undefined ? undefined : toSummary(row);
};

/**
 * Correlations where both ends are still open.
 *
 * The rows themselves are never deleted - a correlation that was drawn is a
 * thing that happened - but the view answers "what is going on right now", so
 * a pair whose other half has been published is not part of the answer. Were
 * it included, the view would reference an incident that is deliberately
 * absent from `openIncidents`, and the UI would have nothing to render it
 * against.
 */
export const openCorrelations = (sql: SqlTag): FleetCorrelationLink[] =>
  sql<FleetCorrelationDbRow>`
    SELECT c.parent_id, c.child_id, c.keywords, c.created_at
    FROM fleet_correlations c
    JOIN fleet_incidents parent ON parent.incident_id = c.parent_id
    JOIN fleet_incidents child  ON child.incident_id  = c.child_id
    WHERE parent.status IN (${OPEN_STATUSES[0]}, ${OPEN_STATUSES[1]}, ${OPEN_STATUSES[2]})
      AND child.status  IN (${OPEN_STATUSES[0]}, ${OPEN_STATUSES[1]}, ${OPEN_STATUSES[2]})
    ORDER BY c.created_at, c.parent_id, c.child_id`.map(toLink);

/** Every correlation ever drawn, open or not. Used by tests and nothing else. */
export const allCorrelations = (sql: SqlTag): FleetCorrelationLink[] =>
  sql<FleetCorrelationDbRow>`
    SELECT parent_id, child_id, keywords, created_at
    FROM fleet_correlations
    ORDER BY created_at, parent_id, child_id`.map(toLink);

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Record what a room reported.
 *
 * `opened_at` is deliberately NOT updated on conflict. The second report for
 * an incident is the terminal one and carries the same timestamp, but if it
 * ever carried a different one, moving the column would move the incident in
 * and out of other incidents' windows retroactively - a correlation drawn
 * yesterday would stop being explicable today.
 *
 * `keywords` is normalised on the way in rather than trusted. The column's
 * bound format is a guarantee the fleet view and the correlation query both
 * rely on, and `normalizeKeywords` is idempotent, so a room that already sent
 * a normalised string is unaffected.
 */
export const upsertFleetIncident = (sql: SqlTag, report: FleetReport): void => {
  const keywords = normalizeKeywords(report.keywords);
  sql`INSERT INTO fleet_incidents
        (incident_id, room, title, severity, status, keywords, opened_at)
      VALUES
        (${report.incidentId}, ${report.room}, ${report.title},
         ${report.severity}, ${report.status}, ${keywords}, ${report.openedAt})
      ON CONFLICT(incident_id) DO UPDATE SET
        room     = excluded.room,
        title    = excluded.title,
        severity = excluded.severity,
        status   = excluded.status,
        keywords = excluded.keywords`;
};

/**
 * Draw one correlation. `created_at` survives a redraw, because the
 * correlation was drawn when it was first noticed, not when it was last
 * confirmed.
 */
export const recordCorrelation = (
  sql: SqlTag,
  link: { parentId: string; childId: string; keywords: string; drawnAt: number }
): void => {
  sql`INSERT INTO fleet_correlations (parent_id, child_id, keywords, created_at)
      VALUES (${link.parentId}, ${link.childId}, ${link.keywords}, ${link.drawnAt})
      ON CONFLICT(parent_id, child_id) DO UPDATE SET
        keywords = excluded.keywords`;
};

// ---------------------------------------------------------------------------
// The one decision
// ---------------------------------------------------------------------------

const asCandidate = (report: FleetReport): CorrelationCandidate => ({
  incidentId: report.incidentId,
  room: report.room,
  keywords: report.keywords,
  openedAt: report.openedAt
});

/**
 * A room reported an incident. Record it, and say whether it is part of
 * something bigger.
 *
 * `now` is a parameter rather than `Date.now()` so the caller's clock is the
 * only clock in the unit - the same discipline the memory layer uses, and what
 * lets a test pin the timestamp a correlation was drawn at.
 *
 * A terminal report short-circuits: the incident is leaving the open set, so
 * there is nothing to correlate it with and nothing to tell the room that it
 * does not already know.
 */
export const recordReport = (
  sql: SqlTag,
  report: FleetReport,
  now: number
): CorrelationVerdict => {
  upsertFleetIncident(sql, report);

  if (!isOpenStatus(report.status)) {
    return closedVerdict(report.incidentId, report.status);
  }

  // Read back rather than trusting the report, so the comparison runs on the
  // normalised keywords the table actually holds.
  const self = getFleetIncident(sql, report.incidentId) ?? asCandidate(report);

  const matches: CorrelationMatch[] = [];
  const group: CorrelationCandidate[] = [self];

  for (const other of openIncidents(sql)) {
    if (other.incidentId === self.incidentId) continue;
    const shared = sharedKeywords(self.keywords, other.keywords);
    if (shared.length < MIN_SHARED_KEYWORDS) continue;
    if (!withinWindow(self.openedAt, other.openedAt)) continue;
    matches.push({ incidentId: other.incidentId, room: other.room, shared });
    group.push(other);
  }

  if (matches.length === 0) return independentVerdict();

  // Pairwise first: each pair's parent is the earlier of the two, which is why
  // the stored grouping does not depend on the order the reports arrived in.
  for (const other of group) {
    if (other.incidentId === self.incidentId) continue;
    const parent = earlierOf(self, other);
    const child = parent.incidentId === self.incidentId ? other : self;
    recordCorrelation(sql, {
      parentId: parent.incidentId,
      childId: child.incidentId,
      keywords: sharedKeywords(parent.keywords, child.keywords).join(" "),
      drawnAt: now
    });
  }

  // The verdict names the parent of the whole group, which may be this
  // incident itself when it is the earliest one open.
  const parentId = (parentOf(group) ?? self).incidentId;

  return {
    correlated: true,
    parentId,
    relatedIncidentIds: matches.map((match) => match.incidentId),
    note: correlatedNote(parentId, self.incidentId, matches)
  };
};

/**
 * The fleet view: every open incident across every room, the rooms they belong
 * to, and the correlations drawn between them.
 *
 * Rooms are derived from the open incidents rather than stored, so a room with
 * nothing open simply is not in the answer. There is no room registry to go
 * stale.
 */
export const fleetView = (sql: SqlTag, generatedAt: number): FleetView => {
  const incidents = openIncidents(sql);

  const counts = new Map<string, number>();
  for (const incident of incidents) {
    counts.set(incident.room, (counts.get(incident.room) ?? 0) + 1);
  }

  return {
    generatedAt,
    rooms: [...counts.entries()]
      .map(([room, openCount]) => ({ room, openIncidents: openCount }))
      .sort((a, b) => a.room.localeCompare(b.room)),
    openIncidents: incidents,
    correlations: openCorrelations(sql)
  };
};
