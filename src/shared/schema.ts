/**
 * The incident database, as DDL.
 *
 * Every column name and type here is a decision bound at PM layer before any
 * unit was written. The memory unit executes these statements; nothing else
 * defines a table. The agents SDK owns its own `cf_agents_*` tables and no
 * code in this repo touches those.
 *
 * Timestamps are epoch milliseconds (INTEGER), never ISO strings: SQLite
 * ORDER BY on an ISO string sorts by text, which is correct by accident until
 * it is not.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS incidents (
     id          TEXT    PRIMARY KEY NOT NULL,
     title       TEXT    NOT NULL,
     severity    TEXT    NOT NULL,
     status      TEXT    NOT NULL,
     summary     TEXT,
     created_at  INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL,
     workflow_id TEXT
   )`,

  // AUTOINCREMENT, not a bare rowid alias: the timeline is read in insertion
  // order and AUTOINCREMENT guarantees ids stay monotonic even after a delete.
  `CREATE TABLE IF NOT EXISTS incident_events (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     incident_id TEXT    NOT NULL,
     kind        TEXT    NOT NULL,
     body        TEXT    NOT NULL,
     meta        TEXT,
     created_at  INTEGER NOT NULL
   )`,

  `CREATE INDEX IF NOT EXISTS idx_incident_events_incident
     ON incident_events (incident_id, id)`,

  // Separate from `incidents` so recall survives an incident row being pruned.
  // `keywords` is a lowercase space-separated string matched with LIKE, because
  // SQLite cannot index into a JSON array without an extension and recall has
  // to work on the free plan.
  // The escalation watch. Agent lifecycle state rather than incident memory,
  // which is why it is not in src/memory: it exists only while a human has not
  // answered the gate, and it is deleted the moment they do.
  //
  // entered_at is stored once and never updated, so escalation N is owed at
  // N x the interval. A tick delayed by eviction then still sees the whole debt
  // instead of forgiving the time the object spent asleep.
  `CREATE TABLE IF NOT EXISTS incident_watches (
     incident_id TEXT    PRIMARY KEY NOT NULL,
     entered_at  INTEGER NOT NULL,
     escalations INTEGER NOT NULL,
     schedule_id TEXT
   )`,

  `CREATE TABLE IF NOT EXISTS incident_memories (
     incident_id TEXT    PRIMARY KEY NOT NULL,
     title       TEXT    NOT NULL,
     severity    TEXT    NOT NULL,
     keywords    TEXT    NOT NULL,
     resolution  TEXT    NOT NULL,
     created_at  INTEGER NOT NULL
   )`
];

export const TABLES = {
  incidents: "incidents",
  events: "incident_events",
  memories: "incident_memories"
} as const;
