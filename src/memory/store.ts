/**
 * The incident store and the recall memory.
 *
 * Every export takes the Agent's `this.sql` tagged template as its first
 * parameter. Nothing here reads `this`, imports the `agents` package, or closes
 * over an Agent instance: passing the tag in rather than subclassing is what
 * lets this file be tested without booting a Durable Object, and it is why the
 * memory and agent units could be written at the same time.
 *
 * `sql` is synchronous - it returns an array, not a promise - because the
 * Durable Object's SQLite is in the same thread as the isolate. None of these
 * functions is async, and a caller that awaits one is awaiting a plain value.
 *
 * Read functions return `undefined` or `[]` on a miss and never throw. Writes
 * do throw, because a failed write is a bug in the caller (a duplicate
 * incident id, say) and swallowing it would leave the timeline silently short.
 */
import type {
  Severity,
  IncidentMemory,
  IncidentRow,
  IncidentStatus,
  SqlTag,
  TimelineEvent,
  TimelineEventKind
} from "../shared/types.js";
import { SCHEMA_STATEMENTS } from "../shared/schema.js";
// Keyword handling is shared, not owned here. Writing a keyword and matching a
// keyword are the same decision, so one module holds both; this unit having its
// own copy is what let the write and match formats drift apart.
import { MAX_KEYWORDS, keywordTokens, normalizeKeywords } from "../shared/keywords.js";

/** An event on its way in: the id is assigned by SQLite, not by the caller. */
export type NewTimelineEvent = {
  incidentId: string;
  kind: TimelineEventKind;
  body: string;
  meta?: Record<string, unknown> | null;
  createdAt: number;
};

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

/**
 * The columns as SQLite hands them back: snake_case, and `meta` still a JSON
 * string. The shared types are the camelCase form, so every read maps once
 * here rather than each caller remembering which side of the boundary it is on.
 */
type IncidentDbRow = {
  id: string;
  title: string;
  severity: string;
  status: string;
  summary: string | null;
  created_at: number;
  updated_at: number;
  workflow_id: string | null;
};

type EventDbRow = {
  id: number;
  incident_id: string;
  kind: string;
  body: string;
  meta: string | null;
  created_at: number;
};

type MemoryDbRow = {
  incident_id: string;
  title: string;
  severity: string;
  keywords: string;
  resolution: string;
  created_at: number;
};

/**
 * `meta` is JSON-encoded TEXT or NULL. A value that is not a JSON object - a
 * bare number, or text some other tool wrote into the column - becomes `null`
 * rather than an exception, because this is on the read path and the read path
 * is the one the UI depends on.
 */
const parseMeta = (raw: string | null): Record<string, unknown> | null => {
  if (raw === null || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const toIncident = (row: IncidentDbRow): IncidentRow => ({
  id: row.id,
  title: row.title,
  severity: row.severity as IncidentRow["severity"],
  status: row.status as IncidentStatus,
  summary: row.summary,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  workflowId: row.workflow_id
});

const toEvent = (row: EventDbRow): TimelineEvent => ({
  id: row.id,
  incidentId: row.incident_id,
  kind: row.kind as TimelineEventKind,
  body: row.body,
  meta: parseMeta(row.meta),
  createdAt: row.created_at
});

const toMemory = (row: MemoryDbRow): IncidentMemory => ({
  incidentId: row.incident_id,
  title: row.title,
  severity: row.severity as IncidentMemory["severity"],
  keywords: row.keywords,
  resolution: row.resolution,
  createdAt: row.created_at
});

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * `sql` only ever reads `strings` as an iterable of literal chunks, so a
 * hand-built array stands in for a real template. This is the one place that
 * needs it: the DDL lives in src/shared/schema.ts as runtime strings, and a
 * statement cannot be a bound parameter.
 *
 * Confined to this helper on purpose. There are no interpolated values here -
 * the only argument is a constant from our own module - so nothing about it is
 * reachable from user input. Every other query in this file is a real tagged
 * template with real placeholders.
 */
const execLiteral = (sql: SqlTag, statement: string): void => {
  const chunks = [statement];
  sql(
    Object.assign(chunks, { raw: chunks }) as unknown as TemplateStringsArray
  );
};

/**
 * Create the incident tables. Safe to call on every Durable Object start: each
 * statement is `IF NOT EXISTS`, so this is the migration story for a single-DO
 * schema - there is no version table because there is nothing yet to migrate
 * from.
 *
 * Executes exactly the statements in src/shared/schema.ts and defines no DDL of
 * its own, so the column list has one home.
 */
export const createTables = (sql: SqlTag): void => {
  for (const statement of SCHEMA_STATEMENTS) execLiteral(sql, statement);
};

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

/**
 * Insert a freshly minted incident. The id comes from IncidentAgent, which is
 * the only thing that mints one, so a conflict here means two incidents were
 * minted with the same id - a bug worth a thrown error rather than an upsert
 * that would quietly overwrite a live incident's title and status.
 */
export const openIncident = (sql: SqlTag, row: IncidentRow): void => {
  sql`INSERT INTO incidents
        (id, title, severity, status, summary, created_at, updated_at, workflow_id)
      VALUES
        (${row.id}, ${row.title}, ${row.severity}, ${row.status},
         ${row.summary}, ${row.createdAt}, ${row.updatedAt}, ${row.workflowId})`;
};

export const getIncident = (
  sql: SqlTag,
  incidentId: string
): IncidentRow | undefined => {
  const rows = sql<IncidentDbRow>`
    SELECT id, title, severity, status, summary, created_at, updated_at, workflow_id
    FROM incidents
    WHERE id = ${incidentId}`;
  const row = rows[0];
  return row === undefined ? undefined : toIncident(row);
};

/**
 * Move an incident's status. `updatedAt` is a parameter rather than
 * `Date.now()` so the caller's clock is the only clock: the agent and the
 * workflow both write here, and a test pins the value.
 */
export const setStatus = (
  sql: SqlTag,
  incidentId: string,
  status: IncidentStatus,
  updatedAt: number
): void => {
  sql`UPDATE incidents
      SET status = ${status}, updated_at = ${updatedAt}
      WHERE id = ${incidentId}`;
};

/**
 * Attach the Workflow instance id once the workflow has actually started.
 *
 * The column is nullable because it is unset between opening the incident and
 * the workflow being created; this does not touch `updated_at`, which tracks
 * changes a human would see in the timeline rather than internal plumbing.
 */
export const setWorkflowId = (
  sql: SqlTag,
  incidentId: string,
  workflowId: string
): void => {
  sql`UPDATE incidents SET workflow_id = ${workflowId} WHERE id = ${incidentId}`;
};

/**
 * Move an incident's severity. Separate from setStatus because escalation
 * raises severity while the status deliberately stays `awaiting_approval` -
 * the incident is still waiting on the same human, it is just louder now.
 */
export const setSeverity = (
  sql: SqlTag,
  incidentId: string,
  severity: Severity,
  updatedAt: number
): void => {
  sql`UPDATE incidents SET severity = ${severity}, updated_at = ${updatedAt}
      WHERE id = ${incidentId}`;
};


// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

/**
 * Append a timeline event and return it with the id SQLite assigned, so the
 * caller can broadcast the same object it just stored instead of re-reading
 * the row to find out what the UI should key off.
 */
export const appendEvent = (
  sql: SqlTag,
  e: NewTimelineEvent
): TimelineEvent => {
  const meta = e.meta === undefined || e.meta === null ? null : JSON.stringify(e.meta);

  // RETURNING keeps this one statement. `last_insert_rowid()` would be a second
  // query, and two statements means a window where a concurrent append on the
  // same Durable Object could be the one whose id comes back.
  const rows = sql<{ id: number }>`
    INSERT INTO incident_events (incident_id, kind, body, meta, created_at)
    VALUES (${e.incidentId}, ${e.kind}, ${e.body}, ${meta}, ${e.createdAt})
    RETURNING id`;

  const id = rows[0]?.id;
  if (id === undefined) {
    // RETURNING is how the caller learns the id it is about to broadcast, so a
    // missing row has to be loud: a 0 here would travel to the UI as a real
    // event id and quietly collide with the next one.
    throw new Error(`appendEvent: insert returned no id for ${e.incidentId}`);
  }

  return {
    id,
    incidentId: e.incidentId,
    kind: e.kind,
    body: e.body,
    meta: e.meta ?? null,
    createdAt: e.createdAt
  };
};

/**
 * The timeline in insertion order.
 *
 * Ordered by `id`, not `created_at`: several events can share a millisecond -
 * a workflow step reports `running` and `complete` well inside one - and only
 * the AUTOINCREMENT id separates them. That is also why the schema uses
 * AUTOINCREMENT rather than a bare rowid alias: the ids stay monotonic even
 * after a delete, so "insertion order" keeps meaning insertion order.
 */
export const listEvents = (
  sql: SqlTag,
  incidentId: string
): TimelineEvent[] => {
  const rows = sql<EventDbRow>`
    SELECT id, incident_id, kind, body, meta, created_at
    FROM incident_events
    WHERE incident_id = ${incidentId}
    ORDER BY id ASC`;
  return rows.map(toEvent);
};

// ---------------------------------------------------------------------------
// Recall memory
// ---------------------------------------------------------------------------

/**
 * Remember a resolved incident.
 *
 * An upsert, unlike `openIncident`: the same incident can be published more
 * than once (a correction, a re-run of the publish step), and the newest
 * resolution is the one worth recalling.
 *
 * Keywords are re-normalised on the way in so the stored string is always in
 * the form the recall query probes for, whoever assembled it.
 */
export const rememberIncident = (sql: SqlTag, memory: IncidentMemory): void => {
  sql`INSERT INTO incident_memories
        (incident_id, title, severity, keywords, resolution, created_at)
      VALUES
        (${memory.incidentId}, ${memory.title}, ${memory.severity},
         ${normalizeKeywords(memory.keywords)}, ${memory.resolution},
         ${memory.createdAt})
      ON CONFLICT (incident_id) DO UPDATE SET
        title      = excluded.title,
        severity   = excluded.severity,
        keywords   = excluded.keywords,
        resolution = excluded.resolution,
        created_at = excluded.created_at`;
};

/** Default page size for recall: enough context for a prompt, not a dump. */
const DEFAULT_RECALL_LIMIT = 5;
const MAX_RECALL_LIMIT = 50;

/**
 * A probe that cannot match any stored keyword string. Keywords are
 * `[a-z0-9-]` tokens separated by single spaces, so `~` appears in no row -
 * and unlike `%` or `_` it is not a LIKE metacharacter, so it matches nothing
 * instead of everything.
 */
const NO_MATCH = "~";

/**
 * How many keyword placeholders the recall query below actually has, written
 * out because a tagged template cannot have a variable number of them.
 *
 * This must equal MAX_KEYWORDS or recall would silently ignore the keywords
 * past the last slot. tests/memory.test.ts asserts the two are equal, so
 * raising the cap without adding a slot fails the suite rather than quietly
 * degrading recall.
 */
// Tied to the keyword cap rather than written out, so raising the cap cannot
// silently drop the keywords past slot 8. A test asserts the two are equal.
export const RECALL_SLOTS = MAX_KEYWORDS;

/**
 * Find past incidents that share keywords with this one, best match first.
 *
 * Why LIKE over a keyword table or JSON: `incident_memories.keywords` is one
 * lowercase space-separated string. SQLite cannot index into a JSON array
 * without an extension, and FTS5 is not available here either, so a scan with
 * `LIKE` is what is actually on offer. The table holds one row per resolved
 * incident in a single chat room - hundreds at the very most - so the scan is
 * the right size of answer, and the alternative (a join table) buys nothing
 * until recall outgrows one Durable Object.
 *
 * Each probe is padded to `' token '` and matched against `' ' || keywords || ' '`,
 * which is a word boundary cheaply: without the padding, "auth" would match a
 * stored "authz" and recall would drift into nonsense.
 *
 * The slot count is fixed at RECALL_SLOTS so this stays one static tagged
 * template with a constant number of placeholders - no SQL is assembled from
 * a variable-length list. Unused slots get `NO_MATCH`, which contributes 0.
 */
/**
 * One remembered incident by id.
 *
 * Semantic recall returns a hit carrying only what fits in vector metadata, so
 * a hit that belongs to this room is read back here at full fidelity rather
 * than reconstructed. A hit from another room has no row here and the caller
 * derives what it can - which is the honest answer, not a fabricated one.
 */
export const getMemory = (
  sql: SqlTag,
  incidentId: string
): IncidentMemory | undefined => {
  const [row] = sql<MemoryDbRow>`
    SELECT incident_id, title, severity, keywords, resolution, created_at
    FROM incident_memories WHERE incident_id = ${incidentId} LIMIT 1`;
  return row ? toMemory(row) : undefined;
};

export const recallSimilar = (
  sql: SqlTag,
  keywords: string | readonly string[],
  excludeIncidentId?: string | null,
  limit: number = DEFAULT_RECALL_LIMIT
): IncidentMemory[] => {
  // Accepts either form because the workflow holds the canonical string while
  // the agent may already have tokens in hand; both normalise to the same set.
  const tokens = (
    typeof keywords === "string" ? keywordTokens(keywords) : [...keywords]
  )
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== "")
    .slice(0, RECALL_SLOTS);

  // No usable keyword means nothing can match. Returning early also keeps the
  // query from degenerating into a full scan that scores every row zero.
  if (tokens.length === 0) return [];

  const effectiveLimit = Math.min(
    Math.max(Math.trunc(limit) || DEFAULT_RECALL_LIMIT, 1),
    MAX_RECALL_LIMIT
  );

  const probe = (i: number): string => {
    const token = tokens[i];
    return token === undefined ? NO_MATCH : ` ${token} `;
  };

  const exclude = excludeIncidentId ?? null;

  // `score` is counted in a subquery because SQLite will not let a WHERE clause
  // in the same SELECT refer to an alias it defines.
  const rows = sql<MemoryDbRow>`
    SELECT incident_id, title, severity, keywords, resolution, created_at
    FROM (
      SELECT incident_id, title, severity, keywords, resolution, created_at,
               (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(0)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(1)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(2)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(3)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(4)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(5)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(6)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(7)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(8)} || '%' THEN 1 ELSE 0 END)
             + (CASE WHEN ' ' || keywords || ' ' LIKE '%' || ${probe(9)} || '%' THEN 1 ELSE 0 END)
             AS score
      FROM incident_memories
      WHERE (${exclude} IS NULL OR incident_id <> ${exclude})
    )
    WHERE score > 0
    ORDER BY score DESC, created_at DESC, incident_id ASC
    LIMIT ${effectiveLimit}`;

  return rows.map(toMemory);
};
