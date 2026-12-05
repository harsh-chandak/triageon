/**
 * The memory unit: the incident store and the recall memory.
 *
 * These run against a real Durable Object's SQLite through the Workers runtime,
 * not a stub, because the things most likely to be wrong here are SQL things -
 * whether `RETURNING` works, whether an alias is visible to a WHERE clause,
 * whether `IF NOT EXISTS` really leaves existing rows alone. A hand-rolled
 * fake sql tag would answer none of those questions.
 *
 * A Durable Object's storage is per instance, so every test takes a distinct
 * instance name and therefore a private database. Tests that share a name
 * share rows, which is the one way this file could pass for the wrong reason.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type {
  IncidentMemory,
  IncidentRow,
  SqlTag,
  TimelineEventKind
} from "../src/shared/types.js";
import {
  MAX_KEYWORDS,
  extractKeywords,
  keywordTokens,
  normalizeKeywords
} from "../src/shared/keywords.js";
import {
  RECALL_SLOTS,
  appendEvent,
  createTables,
  getIncident,
  listEvents,
  openIncident,
  recallSimilar,
  rememberIncident,
  setStatus,
  setWorkflowId
} from "../src/memory/store.js";

/**
 * Reach the Agent's own `this.sql` tag.
 *
 * It has to be bound: the SDK implements `sql` as a class method that reads
 * `this.ctx.storage`, so pulling the function off the instance and calling it
 * standalone throws on `this`. IncidentAgent binds it once for the same reason.
 *
 * The cast is because IncidentAgent belongs to another unit: the memory layer
 * is written against the SqlTag type in shared/types.ts, never against the
 * agent class.
 */
const withSql = async <T>(
  instanceName: string,
  fn: (sql: SqlTag) => T
): Promise<T> => {
  const stub = env.IncidentAgent.get(env.IncidentAgent.idFromName(instanceName));
  return runInDurableObject(stub, (instance) => {
    const agent = instance as unknown as { sql: SqlTag };
    return fn(agent.sql.bind(agent) as SqlTag);
  });
};

/** A fixed clock: nothing in the memory layer reads Date.now() for itself. */
const T0 = 1_767_225_600_000;

const incident = (over: Partial<IncidentRow> = {}): IncidentRow => ({
  id: "inc_m4k2p1_9f3a",
  title: "Checkout returning 5xx",
  severity: "sev2",
  status: "new",
  summary: null,
  createdAt: T0,
  updatedAt: T0,
  workflowId: null,
  ...over
});

const memory = (over: Partial<IncidentMemory> = {}): IncidentMemory => ({
  incidentId: "inc_past_0001",
  title: "Checkout 5xx spike",
  severity: "sev2",
  keywords: "checkout 5xx database pool saturated",
  resolution: "Connection pool was exhausted; raised max connections.",
  createdAt: T0 - 86_400_000,
  ...over
});

describe("createTables", () => {
  it("creates the three incident tables", async () => {
    const names = await withSql("mem-ddl", (sql) => {
      createTables(sql);
      return sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`.map(
        (r) => r.name
      );
    });

    expect(names).toContain("incidents");
    expect(names).toContain("incident_events");
    expect(names).toContain("incident_memories");
  });

  it("is idempotent and does not drop rows already written", async () => {
    // The failure this guards is a `createTables` that issues DROP/CREATE, or
    // forgets IF NOT EXISTS: either way the second call on a Durable Object
    // restart would take the incident history with it.
    const found = await withSql("mem-ddl-twice", (sql) => {
      createTables(sql);
      openIncident(sql, incident());
      createTables(sql);
      createTables(sql);
      return getIncident(sql, "inc_m4k2p1_9f3a");
    });

    expect(found?.title).toBe("Checkout returning 5xx");
  });
});

describe("incidents", () => {
  it("round-trips a row, mapping snake_case columns to the shared type", async () => {
    const found = await withSql("mem-incident", (sql) => {
      createTables(sql);
      openIncident(
        sql,
        incident({ summary: "Orders are failing at payment.", severity: "sev1" })
      );
      return getIncident(sql, "inc_m4k2p1_9f3a");
    });

    expect(found).toEqual({
      id: "inc_m4k2p1_9f3a",
      title: "Checkout returning 5xx",
      severity: "sev1",
      status: "new",
      summary: "Orders are failing at payment.",
      createdAt: T0,
      updatedAt: T0,
      workflowId: null
    });
    // Timestamps are epoch milliseconds on both sides of SQLite, never an ISO
    // string: an ISO string would survive this round trip but sort by text.
    expect(typeof found?.createdAt).toBe("number");
  });

  it("returns undefined for an unknown id rather than throwing", async () => {
    const found = await withSql("mem-incident-miss", (sql) => {
      createTables(sql);
      return getIncident(sql, "inc_nope_0000");
    });
    expect(found).toBeUndefined();
  });

  it("moves status with the caller's timestamp, and attaches a workflow id", async () => {
    const [afterStatus, afterWorkflow] = await withSql("mem-moves", (sql) => {
      createTables(sql);
      openIncident(sql, incident());

      setStatus(sql, "inc_m4k2p1_9f3a", "awaiting_approval", T0 + 4_000);
      const a = getIncident(sql, "inc_m4k2p1_9f3a");

      setWorkflowId(sql, "inc_m4k2p1_9f3a", "wf_01hx9");
      const b = getIncident(sql, "inc_m4k2p1_9f3a");

      return [a, b] as const;
    });

    expect(afterStatus?.status).toBe("awaiting_approval");
    expect(afterStatus?.updatedAt).toBe(T0 + 4_000);
    expect(afterStatus?.workflowId).toBeNull();

    expect(afterWorkflow?.workflowId).toBe("wf_01hx9");
    expect(afterWorkflow?.status).toBe("awaiting_approval");
    // Attaching the workflow id is plumbing, not something a human sees in the
    // timeline, so it must not bump updated_at.
    expect(afterWorkflow?.updatedAt).toBe(T0 + 4_000);
  });

  it("leaves other incidents alone when one moves", async () => {
    const other = await withSql("mem-moves-scope", (sql) => {
      createTables(sql);
      openIncident(sql, incident({ id: "inc_a_0001" }));
      openIncident(sql, incident({ id: "inc_b_0002" }));
      setStatus(sql, "inc_a_0001", "published", T0 + 1);
      setWorkflowId(sql, "inc_a_0001", "wf_a");
      return getIncident(sql, "inc_b_0002");
    });

    expect(other?.status).toBe("new");
    expect(other?.workflowId).toBeNull();
  });
});

describe("timeline", () => {
  it("round-trips in insertion order even when every event shares a millisecond", async () => {
    // Several events really do land in one millisecond - a workflow step
    // reports `running` and `complete` well inside one - so they all get T0
    // here. Only the AUTOINCREMENT id can separate them, which means this test
    // fails if listEvents ever orders by created_at.
    const bodies: [TimelineEventKind, string][] = [
      ["human_message", "checkout is 5xxing"],
      ["workflow_progress", "collect-signals running"],
      ["hypothesis", "connection pool exhausted"],
      ["draft_update", "We are investigating elevated errors."],
      ["approval_decision", "approved"],
      ["published_update", "Resolved."]
    ];

    const { returned, read } = await withSql("mem-timeline", (sql) => {
      createTables(sql);
      const r = bodies.map(([kind, body]) =>
        appendEvent(sql, {
          incidentId: "inc_m4k2p1_9f3a",
          kind,
          body,
          createdAt: T0
        })
      );
      return { returned: r, read: listEvents(sql, "inc_m4k2p1_9f3a") };
    });

    expect(read.map((e) => e.body)).toEqual(bodies.map(([, body]) => body));
    expect(read.map((e) => e.kind)).toEqual(bodies.map(([kind]) => kind));

    // appendEvent reports the id SQLite assigned, so the caller can broadcast
    // the object it just stored instead of re-reading the row.
    expect(returned.map((e) => e.id)).toEqual(read.map((e) => e.id));
    expect(new Set(returned.map((e) => e.id)).size).toBe(bodies.length);
    expect(returned.every((e) => e.id > 0)).toBe(true);
  });

  it("stores meta as JSON and reads it back as an object, or null when absent", async () => {
    const read = await withSql("mem-timeline-meta", (sql) => {
      createTables(sql);
      appendEvent(sql, {
        incidentId: "inc_m4k2p1_9f3a",
        kind: "workflow_progress",
        body: "collect-signals",
        meta: { step: "collect-signals", status: "running", attempt: 2 },
        createdAt: T0
      });
      appendEvent(sql, {
        incidentId: "inc_m4k2p1_9f3a",
        kind: "agent_message",
        body: "no meta here",
        createdAt: T0 + 1
      });
      appendEvent(sql, {
        incidentId: "inc_m4k2p1_9f3a",
        kind: "error",
        body: "model call failed",
        meta: null,
        createdAt: T0 + 2
      });
      return listEvents(sql, "inc_m4k2p1_9f3a");
    });

    expect(read[0]?.meta).toEqual({
      step: "collect-signals",
      status: "running",
      attempt: 2
    });
    expect(read[1]?.meta).toBeNull();
    expect(read[2]?.meta).toBeNull();
  });

  it("reads only the asked-for incident's events, and [] for a miss", async () => {
    const { mine, theirs, missing } = await withSql("mem-timeline-scope", (sql) => {
      createTables(sql);
      appendEvent(sql, { incidentId: "inc_a_0001", kind: "agent_message", body: "a1", createdAt: T0 });
      appendEvent(sql, { incidentId: "inc_b_0002", kind: "agent_message", body: "b1", createdAt: T0 });
      appendEvent(sql, { incidentId: "inc_a_0001", kind: "agent_message", body: "a2", createdAt: T0 });
      return {
        mine: listEvents(sql, "inc_a_0001"),
        theirs: listEvents(sql, "inc_b_0002"),
        missing: listEvents(sql, "inc_zzz_9999")
      };
    });

    expect(mine.map((e) => e.body)).toEqual(["a1", "a2"]);
    expect(theirs.map((e) => e.body)).toEqual(["b1"]);
    expect(missing).toEqual([]);
  });
});

describe("recall", () => {
  it("finds a past incident by a shared keyword and excludes the current one", async () => {
    const hits = await withSql("mem-recall", (sql) => {
      createTables(sql);
      rememberIncident(sql, memory());
      rememberIncident(
        sql,
        memory({
          incidentId: "inc_past_0002",
          title: "CDN cache purge storm",
          keywords: "cdn cache purge edge",
          resolution: "Rate-limited purges.",
          createdAt: T0 - 172_800_000
        })
      );
      // The incident doing the recalling also has a memory row; it must not
      // recall itself, which is what makes the exclude parameter load-bearing.
      rememberIncident(
        sql,
        memory({
          incidentId: "inc_m4k2p1_9f3a",
          title: "Checkout returning 5xx",
          keywords: "checkout 5xx database",
          resolution: "n/a",
          createdAt: T0
        })
      );

      return recallSimilar(
        sql,
        extractKeywords("Checkout is throwing 5xx again, database pool looks saturated"),
        "inc_m4k2p1_9f3a",
        5
      );
    });

    expect(hits.map((h) => h.incidentId)).toEqual(["inc_past_0001"]);
    expect(hits[0]?.resolution).toContain("Connection pool");
  });

  it("ranks the memory sharing the most keywords first", async () => {
    const hits = await withSql("mem-recall-rank", (sql) => {
      createTables(sql);
      // One shared keyword ("database"), written most recently, so it would win
      // on created_at alone. Score has to beat recency.
      rememberIncident(
        sql,
        memory({
          incidentId: "inc_one_match",
          keywords: "database migration lock",
          createdAt: T0
        })
      );
      // Three shared keywords, oldest row.
      rememberIncident(
        sql,
        memory({
          incidentId: "inc_three_match",
          keywords: "checkout database pool",
          createdAt: T0 - 604_800_000
        })
      );

      return recallSimilar(sql, "checkout database pool", null, 5);
    });

    expect(hits.map((h) => h.incidentId)).toEqual([
      "inc_three_match",
      "inc_one_match"
    ]);
  });

  it("respects the limit", async () => {
    const { capped, all } = await withSql("mem-recall-limit", (sql) => {
      createTables(sql);
      for (let i = 0; i < 6; i++) {
        rememberIncident(
          sql,
          memory({
            incidentId: `inc_past_000${i}`,
            keywords: "checkout latency",
            createdAt: T0 - i * 1_000
          })
        );
      }
      return {
        capped: recallSimilar(sql, "checkout", null, 2),
        all: recallSimilar(sql, "checkout", null, 50)
      };
    });

    expect(capped).toHaveLength(2);
    expect(all).toHaveLength(6);
    // Equal scores fall back to most recent first.
    expect(capped[0]?.incidentId).toBe("inc_past_0000");
  });

  it("returns an empty array rather than throwing when nothing matches", async () => {
    const { noRows, noMatch, noKeywords } = await withSql("mem-recall-miss", (sql) => {
      createTables(sql);
      const a = recallSimilar(sql, "checkout database", null, 5);
      rememberIncident(sql, memory());
      return {
        noRows: a,
        noMatch: recallSimilar(sql, "kubernetes eviction nodepool", null, 5),
        // Nothing but stopwords: there is no keyword to probe with.
        noKeywords: recallSimilar(sql, "the issue is that it is happening", null, 5)
      };
    });

    expect(noRows).toEqual([]);
    expect(noMatch).toEqual([]);
    expect(noKeywords).toEqual([]);
  });

  it("matches whole keywords only", async () => {
    const hits = await withSql("mem-recall-boundary", (sql) => {
      createTables(sql);
      rememberIncident(sql, memory({ incidentId: "inc_authz", keywords: "authz sidecar crashloop" }));
      // Each probe is padded to ` token `, so "auth" must not match "authz".
      // Without the padding this returns the row and recall drifts into noise.
      return recallSimilar(sql, "auth", null, 5);
    });

    expect(hits).toEqual([]);
  });

  it("accepts a token array as well as the canonical string", async () => {
    const hits = await withSql("mem-recall-tokens", (sql) => {
      createTables(sql);
      rememberIncident(sql, memory({ incidentId: "inc_cdn", keywords: "cdn cache purge" }));
      return recallSimilar(sql, ["cdn", "purge"], null, 5);
    });

    expect(hits.map((h) => h.incidentId)).toEqual(["inc_cdn"]);
  });

  it("re-remembering an incident replaces its memory instead of conflicting", async () => {
    const hits = await withSql("mem-recall-upsert", (sql) => {
      createTables(sql);
      rememberIncident(sql, memory({ resolution: "First guess." }));
      rememberIncident(sql, memory({ resolution: "Actually the pool, corrected." }));
      return recallSimilar(sql, "checkout database", null, 5);
    });

    expect(hits).toHaveLength(1);
    expect(hits[0]?.resolution).toBe("Actually the pool, corrected.");
  });

  it("normalises keywords on the way in, so a hand-assembled string still recalls", async () => {
    const hits = await withSql("mem-recall-normalise", (sql) => {
      createTables(sql);
      rememberIncident(
        sql,
        memory({ incidentId: "inc_messy", keywords: "Checkout, TIMEOUTS!!  and the DATABASE" })
      );
      return recallSimilar(sql, "timeout", null, 5);
    });

    expect(hits.map((h) => h.incidentId)).toEqual(["inc_messy"]);
  });

  it("keeps a recall slot for every keyword extraction can produce", () => {
    // If the cap is raised without adding a placeholder to the recall query,
    // the extra keywords would be dropped silently. Fail here instead.
    expect(RECALL_SLOTS).toBe(MAX_KEYWORDS);
  });

  it("uses every slot: the eighth keyword still matches", async () => {
    const hits = await withSql("mem-recall-slots", (sql) => {
      createTables(sql);
      rememberIncident(sql, memory({ incidentId: "inc_eighth", keywords: "eighth" }));
      const seven = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf"];
      return recallSimilar(sql, [...seven, "eighth"], null, 5);
    });

    expect(hits.map((h) => h.incidentId)).toEqual(["inc_eighth"]);
  });
});

describe("keyword extraction", () => {
  it("lowercases, drops punctuation and keeps hyphenated jargon", () => {
    expect(keywordTokens("Checkout 5xx-rate spiking in us-east-1!")).toEqual([
      "checkout",
      "5xx-rate",
      "spiking",
      "us-east-1"
    ]);
  });

  it("drops stopwords and chatter that every report contains", () => {
    expect(extractKeywords("Hey team, I think there is an issue with the checkout service")).toBe(
      "checkout service"
    );
  });

  it("keeps short tokens only when they carry a digit", () => {
    expect(keywordTokens("s3 p1 to be or at 5 db")).toEqual(["s3", "p1"]);
  });

  it("depluralises so a plural report recalls a singular memory", () => {
    expect(extractKeywords("intermittent timeouts on orders")).toBe(
      "intermittent timeout order"
    );
    // Length-gated and `ss`-gated, so short jargon and real double-s words
    // are left alone.
    expect(keywordTokens("across loss pods")).toEqual(["across", "loss", "pods"]);
  });

  it("dedupes, keeps first-appearance order and caps the list", () => {
    // More distinct terms than the cap, so the tail genuinely has to be cut.
    const text =
      "latency latency alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo";
    const tokens = keywordTokens(text);
    expect(tokens).toHaveLength(MAX_KEYWORDS);
    expect(tokens[0]).toBe("latency");
    expect(new Set(tokens).size).toBe(tokens.length);
    // Past the cap, in order, and therefore dropped.
    expect(tokens).not.toContain("juliett");
    expect(tokens).not.toContain("kilo");
  });

  it("emits only characters that are safe in a LIKE probe", () => {
    // The recall query has no ESCAPE clause, which is only sound because
    // extraction cannot emit `%`, `_` or a space inside a token.
    const tokens = keywordTokens("50% _disk_ full; alerts 100%_ fired");
    expect(tokens.every((t) => /^[a-z0-9-]+$/.test(t))).toBe(true);
  });

  it("is idempotent on its own output", () => {
    const once = extractKeywords("Payments API returning 503s for EU customers");
    expect(normalizeKeywords(once)).toBe(once);
  });

  it("returns an empty string when there is nothing worth remembering", () => {
    expect(extractKeywords("")).toBe("");
    expect(extractKeywords("the and is it was")).toBe("");
  });
});
