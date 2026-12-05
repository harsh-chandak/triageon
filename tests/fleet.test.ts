/**
 * The fleet unit: IncidentCommander and the correlation rule it applies.
 *
 * Nothing here touches `env.AI`, and the unit under test contains no reference
 * to it: the commander spends no neurons. Every assertion below is about
 * arithmetic on timestamps, set intersection on keywords, and SQL.
 *
 * The tests come in three layers, for three different reasons:
 *
 *   1. The rule itself is pure, so it is tested as a function. The window
 *      boundary and the two-keyword threshold are the parts most likely to be
 *      wrong, and they deserve assertions that cannot be confounded by
 *      storage.
 *   2. The commander's record is tested against real Durable Object SQLite,
 *      because the things most likely to be wrong there are SQL things -
 *      whether the upsert leaves `opened_at` alone, whether the join really
 *      drops a correlation whose other half closed. A hand-rolled fake `sql`
 *      tag would answer none of that. Every test takes its own instance name
 *      and therefore a private database; tests that shared a name would share
 *      rows, which is the one way this file could pass for the wrong reason.
 *   3. The Durable Object class is tested over RPC, which is how IncidentAgent
 *      will reach it. That layer needs the class exported from src/index.ts by
 *      the lead; see the comment on `commanderIsExported`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  CORRELATION_WINDOW_MS,
  MIN_SHARED_KEYWORDS,
  closedNote,
  correlatedNote,
  correlates,
  earlierOf,
  independentNote,
  sharedKeywords,
  unavailableNote,
  unavailableVerdict,
  withinWindow
} from "../src/fleet/correlate.js";
import {
  allCorrelations,
  createFleetTables,
  fleetView,
  getFleetIncident,
  openCorrelations,
  openIncidents,
  recordReport
} from "../src/fleet/store.js";
import type { FleetView } from "../src/fleet/store.js";
import type { IncidentCommander } from "../src/fleet/incident-commander.js";
// Imported for one reason: to ask whether the entry point re-exports the
// Durable Object class yet. A binding in wrangler.jsonc is not enough - the
// runtime resolves a class by its export from the main module - and asking the
// module directly is cheaper and quieter than attempting an RPC call and
// catching the failure.
import * as entryPoint from "../src/index.js";
import { extractKeywords, keywordTokens } from "../src/shared/keywords.js";
import type { CorrelationVerdict, FleetReport, SqlTag } from "../src/shared/types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A fixed wall clock, so no assertion below depends on when it ran. */
const T0 = 1_767_000_000_000;
const MINUTE = 60_000;

/**
 * The bound incident id format - `inc_` plus base36 epoch milliseconds plus a
 * four-character tail - built here rather than imported, because the format is
 * what makes the parent tie-break meaningful: ids sort by creation time.
 */
const idAt = (openedAt: number, tail: string): string =>
  `inc_${openedAt.toString(36)}_${tail}`;

/**
 * The keyword strings go through the shared recall module, exactly as the room
 * agent produces them. Hand-written keyword strings would let this file pass
 * while the real pipeline produced something else.
 */
const CHECKOUT_EU = extractKeywords("checkout latency spiking in eu-west-1");
const CHECKOUT_PAYMENTS = extractKeywords("checkout latency on the payments api");
const CHECKOUT_QUEUE = extractKeywords("checkout queue depth growing");

const fleetReport = (
  incidentId: string,
  room: string,
  keywords: string,
  openedAt: number,
  over: Partial<FleetReport> = {}
): FleetReport => ({
  incidentId,
  room,
  title: `${room} incident`,
  severity: "sev2",
  status: "new",
  keywords,
  openedAt,
  ...over
});

const candidate = (incidentId: string, room: string, keywords: string, openedAt: number) => ({
  incidentId,
  room,
  keywords,
  openedAt
});

// ---------------------------------------------------------------------------
// A real SQLite database to run the store against
// ---------------------------------------------------------------------------

/**
 * Whether the lead has exported IncidentCommander from src/index.ts yet.
 *
 * The binding and the `v2` migration are already in wrangler.jsonc, but a
 * Durable Object class is only reachable once the entry point exports it, and
 * src/index.ts belongs to the lead. Rather than leave the whole unit untested
 * until that lands, the store is written against the `SqlTag` type - exactly
 * like src/memory - so its behaviour can be exercised in any Durable Object's
 * SQLite. When the class is reachable the tests use its own instances; until
 * then they borrow the room agent's database as a host and test identical
 * code paths. Only the thin RPC wrapper genuinely needs the export, and that
 * block skips rather than failing for someone else's unfinished file.
 */
const commanderIsExported = "IncidentCommander" in entryPoint;

const HOST = (
  commanderIsExported ? env.IncidentCommander : env.IncidentAgent
) as DurableObjectNamespace;

/**
 * `sql` must stay bound: the SDK implements it as a class method that reads
 * `this.ctx.storage`, so pulling the function off the instance and calling it
 * standalone throws on `this`. Both Durable Objects in this repo bind it once
 * for the same reason.
 */
const withSql = async <T>(
  instanceName: string,
  fn: (sql: SqlTag) => T
): Promise<T> => {
  const stub = HOST.get(HOST.idFromName(instanceName));
  return runInDurableObject(stub, (instance) => {
    const host = instance as unknown as { sql: SqlTag };
    const sql = host.sql.bind(host) as SqlTag;
    createFleetTables(sql);
    return fn(sql);
  });
};

// ---------------------------------------------------------------------------
// 1. The rule
// ---------------------------------------------------------------------------

describe("the correlation rule", () => {
  it("uses the shared recall keyword module, so a dotted host stays one term", () => {
    // The bug this guards against is the one that already happened a layer
    // down: a second tokenizer split "api.example.com" into three terms, so a
    // stored keyword could never match. Correlation matching on its own
    // tokenizer would reintroduce it between rooms.
    expect(keywordTokens("api.example.com")).toEqual(["api.example.com"]);
    expect(
      [...sharedKeywords("api.example.com timeouts", "api.example.com timeout")].sort()
    ).toEqual(["api.example.com", "timeout"]);
  });

  it("has fixtures that share what the rest of the file assumes", () => {
    // Stated as a test rather than a comment: if the keyword module changes
    // its stop list, this fails first and names the reason, instead of six
    // correlation tests failing for an unrelated-looking cause.
    expect(sharedKeywords(CHECKOUT_EU, CHECKOUT_PAYMENTS)).toEqual([
      "checkout",
      "latency"
    ]);
    expect(sharedKeywords(CHECKOUT_EU, CHECKOUT_QUEUE)).toEqual(["checkout"]);
  });

  it("correlates two incidents sharing two keywords inside the window", () => {
    const a = candidate(idAt(T0, "0001"), "storefront", CHECKOUT_EU, T0);
    const b = candidate(idAt(T0 + MINUTE, "0002"), "payments", CHECKOUT_PAYMENTS, T0 + MINUTE);
    expect(correlates(a, b)).toBe(true);
    expect(correlates(b, a)).toBe(true);
  });

  it("does not correlate on a single shared keyword, however close in time", () => {
    const a = candidate(idAt(T0, "0001"), "storefront", CHECKOUT_EU, T0);
    const c = candidate(idAt(T0, "0003"), "platform", CHECKOUT_QUEUE, T0);
    expect(sharedKeywords(a.keywords, c.keywords)).toHaveLength(MIN_SHARED_KEYWORDS - 1);
    expect(correlates(a, c)).toBe(false);
  });

  it("does not correlate the same pair once they fall outside the window", () => {
    const a = candidate(idAt(T0, "0001"), "storefront", CHECKOUT_EU, T0);
    const far = candidate(
      idAt(T0 + CORRELATION_WINDOW_MS + 1, "0002"),
      "payments",
      CHECKOUT_PAYMENTS,
      T0 + CORRELATION_WINDOW_MS + 1
    );
    // Same keywords as the correlating pair above; only the clock changed.
    expect(sharedKeywords(a.keywords, far.keywords)).toHaveLength(2);
    expect(correlates(a, far)).toBe(false);
  });

  it("treats the window as inclusive at exactly fifteen minutes", () => {
    expect(withinWindow(T0, T0 + CORRELATION_WINDOW_MS)).toBe(true);
    expect(withinWindow(T0, T0 + CORRELATION_WINDOW_MS + 1)).toBe(false);
    expect(withinWindow(T0, T0 - CORRELATION_WINDOW_MS)).toBe(true);
    expect(CORRELATION_WINDOW_MS).toBe(15 * MINUTE);
  });

  it("makes the earlier incident the parent whichever way round it is asked", () => {
    const first = candidate(idAt(T0, "0001"), "storefront", CHECKOUT_EU, T0);
    const second = candidate(
      idAt(T0 + MINUTE, "0002"),
      "payments",
      CHECKOUT_PAYMENTS,
      T0 + MINUTE
    );
    expect(earlierOf(first, second).incidentId).toBe(first.incidentId);
    expect(earlierOf(second, first).incidentId).toBe(first.incidentId);
  });

  it("breaks an identical-millisecond tie on the id, which sorts by mint time", () => {
    const a = candidate(idAt(T0, "000a"), "storefront", CHECKOUT_EU, T0);
    const b = candidate(idAt(T0, "000b"), "payments", CHECKOUT_PAYMENTS, T0);
    expect(earlierOf(a, b).incidentId).toBe(a.incidentId);
    expect(earlierOf(b, a).incidentId).toBe(a.incidentId);
  });
});

describe("the note the commander writes", () => {
  it("names the related incident, its room, the shared keywords and the parent", () => {
    const note = correlatedNote("inc_parent", "inc_self", [
      { incidentId: "inc_parent", room: "payments", shared: ["checkout", "latency"] }
    ]);
    expect(note.startsWith("Incident commander: ")).toBe(true);
    expect(note).toContain("1 other open incident");
    expect(note).toContain("inc_parent in payments (shared keywords: checkout, latency)");
    expect(note).toContain("15 minutes");
    expect(note).toContain("inc_parent opened first, so it is the parent");
  });

  it("says so plainly when the reporting incident is itself the parent", () => {
    const note = correlatedNote("inc_self", "inc_self", [
      { incidentId: "inc_other", room: "web", shared: ["checkout", "latency"] }
    ]);
    expect(note).toContain("this incident opened first, so it is the parent");
    expect(note).not.toContain("inc_self opened first");
  });

  it("agrees with the data on count and plural", () => {
    const note = correlatedNote("inc_a", "inc_self", [
      { incidentId: "inc_a", room: "payments", shared: ["checkout", "latency"] },
      { incidentId: "inc_b", room: "web", shared: ["checkout", "5xx"] }
    ]);
    expect(note).toContain("2 other open incidents");
    expect(note).toContain("each opened inside 15 minutes");
    expect(note).toContain("inc_b in web (shared keywords: checkout, 5xx)");
  });

  it("states the rule that did not fire, rather than only the verdict", () => {
    expect(independentNote()).toBe(
      "Incident commander: no other open incident shares two or more keywords with this one inside 15 minutes."
    );
  });

  it("keeps unavailable distinguishable from independent", () => {
    // The bound outcome set is correlated | independent | unavailable, and the
    // whole point of the third one is that an unreachable commander must not
    // read like "nothing correlated".
    expect(unavailableNote()).not.toBe(independentNote());
    expect(unavailableNote()).toContain("unreachable");
    expect(unavailableVerdict()).toEqual({
      correlated: false,
      relatedIncidentIds: [],
      note: unavailableNote()
    });
  });

  it("says where a terminal incident went", () => {
    expect(closedNote("inc_x", "published")).toBe(
      "Incident commander: inc_x reached published and has left the open set."
    );
  });
});

// ---------------------------------------------------------------------------
// 2. The commander's record, against real SQLite
// ---------------------------------------------------------------------------

describe("the commander's record", () => {
  it("correlates two rooms sharing two keywords inside the window, first as parent", async () => {
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + 2 * MINUTE, "0002");

    const verdicts = await withSql("record-correlates", (sql) => [
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0),
      recordReport(
        sql,
        fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + 2 * MINUTE),
        T0 + 2 * MINUTE
      )
    ]);

    // The first report had nothing to correlate with.
    expect(verdicts[0]).toMatchObject({ correlated: false, relatedIncidentIds: [] });

    const second = verdicts[1] as CorrelationVerdict;
    expect(second.correlated).toBe(true);
    expect(second.parentId).toBe(firstId);
    expect(second.relatedIncidentIds).toEqual([firstId]);
    expect(second.note).toContain(`${firstId} in storefront`);
    expect(second.note).toContain("shared keywords: checkout, latency");
  });

  it("stores the correlation as a pair, parent first", async () => {
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + 2 * MINUTE, "0002");

    const links = await withSql("record-pair", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      recordReport(
        sql,
        fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + 2 * MINUTE),
        T0 + 3 * MINUTE
      );
      return allCorrelations(sql);
    });

    expect(links).toEqual([
      {
        parentId: firstId,
        childId: secondId,
        sharedKeywords: ["checkout", "latency"],
        drawnAt: T0 + 3 * MINUTE
      }
    ]);
  });

  it("leaves a single shared keyword uncorrelated", async () => {
    const firstId = idAt(T0, "0001");
    const otherId = idAt(T0 + MINUTE, "0003");

    const { verdict, links } = await withSql("record-one-keyword", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      const verdict = recordReport(
        sql,
        fleetReport(otherId, "platform", CHECKOUT_QUEUE, T0 + MINUTE),
        T0 + MINUTE
      );
      return { verdict, links: allCorrelations(sql) };
    });

    expect(verdict).toEqual({
      correlated: false,
      relatedIncidentIds: [],
      note: independentNote()
    });
    expect(verdict.parentId).toBeUndefined();
    expect(links).toEqual([]);
    // Both are still open and still visible; "independent" is not "forgotten".
    expect((await openSetOf("record-one-keyword")).map((i) => i.incidentId)).toEqual([
      firstId,
      otherId
    ]);
  });

  it("leaves the same pair uncorrelated once it is outside the window", async () => {
    const firstId = idAt(T0, "0001");
    const lateAt = T0 + CORRELATION_WINDOW_MS + 1;
    const lateId = idAt(lateAt, "0002");

    const { verdict, links } = await withSql("record-outside-window", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      const verdict = recordReport(
        sql,
        fleetReport(lateId, "payments", CHECKOUT_PAYMENTS, lateAt),
        lateAt
      );
      return { verdict, links: allCorrelations(sql) };
    });

    expect(verdict.correlated).toBe(false);
    expect(verdict.note).toBe(independentNote());
    expect(links).toEqual([]);
  });

  it("draws the same parent whichever report arrives first", async () => {
    const earlyId = idAt(T0, "0001");
    const lateId = idAt(T0 + 5 * MINUTE, "0002");
    const early = fleetReport(earlyId, "storefront", CHECKOUT_EU, T0);
    const late = fleetReport(lateId, "payments", CHECKOUT_PAYMENTS, T0 + 5 * MINUTE);

    // The out-of-order room reports late-then-early, which is what a slow
    // first report or a retried one actually looks like.
    const inOrder = await withSql("record-order-forward", (sql) => {
      recordReport(sql, early, T0);
      return recordReport(sql, late, T0 + 5 * MINUTE);
    });
    const reversed = await withSql("record-order-reversed", (sql) => {
      recordReport(sql, late, T0 + 5 * MINUTE);
      return recordReport(sql, early, T0 + 6 * MINUTE);
    });

    expect(inOrder.parentId).toBe(earlyId);
    expect(reversed.parentId).toBe(earlyId);
    // The reporting incident is the parent this time, and the note says so.
    expect(reversed.note).toContain("this incident opened first");
    expect((await linksOf("record-order-reversed"))[0]).toMatchObject({
      parentId: earlyId,
      childId: lateId
    });
  });

  it("takes a terminal incident out of the open set and out of the view", async () => {
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + MINUTE, "0002");

    const view = await withSql("record-terminal", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      recordReport(
        sql,
        fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + MINUTE),
        T0 + MINUTE
      );
      expect(openCorrelations(sql)).toHaveLength(1);

      // The room's second and last report: the incident ended.
      const closing = recordReport(
        sql,
        fleetReport(firstId, "storefront", CHECKOUT_EU, T0, { status: "published" }),
        T0 + 9 * MINUTE
      );
      expect(closing).toEqual({
        correlated: false,
        relatedIncidentIds: [],
        note: closedNote(firstId, "published")
      });

      // The row is still there with its new status - the correlation that was
      // drawn is a thing that happened - but it has left the open set.
      expect(getFleetIncident(sql, firstId)?.status).toBe("published");
      expect(allCorrelations(sql)).toHaveLength(1);
      return fleetView(sql, T0 + 9 * MINUTE);
    });

    expect(view.openIncidents.map((i) => i.incidentId)).toEqual([secondId]);
    expect(view.correlations).toEqual([]);
    expect(view.rooms).toEqual([{ room: "payments", openIncidents: 1 }]);
  });

  it("will not correlate a new incident with one that has already closed", async () => {
    const closedId = idAt(T0, "0001");
    const freshId = idAt(T0 + MINUTE, "0002");

    const verdict = await withSql("record-terminal-no-correlate", (sql) => {
      const open = fleetReport(closedId, "storefront", CHECKOUT_EU, T0);
      recordReport(sql, open, T0);
      recordReport(sql, { ...open, status: "failed" }, T0 + 30_000);
      return recordReport(
        sql,
        fleetReport(freshId, "payments", CHECKOUT_PAYMENTS, T0 + MINUTE),
        T0 + MINUTE
      );
    });

    expect(verdict.correlated).toBe(false);
    expect(verdict.relatedIncidentIds).toEqual([]);
  });

  it("keeps opened_at from the first report, so windows cannot move retroactively", async () => {
    const id = idAt(T0, "0001");
    const stored = await withSql("record-upsert-opened-at", (sql) => {
      recordReport(sql, fleetReport(id, "storefront", CHECKOUT_EU, T0), T0);
      recordReport(
        sql,
        fleetReport(id, "storefront", CHECKOUT_EU, T0 + 60 * MINUTE, {
          status: "triaging",
          severity: "sev1"
        }),
        T0 + 60 * MINUTE
      );
      return getFleetIncident(sql, id);
    });

    expect(stored?.openedAt).toBe(T0);
    expect(stored?.severity).toBe("sev1");
    expect(stored?.status).toBe("triaging");
  });

  it("redraws rather than duplicates when a room reports the same incident twice", async () => {
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + MINUTE, "0002");
    const second = fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + MINUTE);

    const links = await withSql("record-idempotent", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      recordReport(sql, second, T0 + MINUTE);
      recordReport(sql, { ...second, status: "triaging" }, T0 + 2 * MINUTE);
      return allCorrelations(sql);
    });

    expect(links).toHaveLength(1);
    // created_at survives a redraw: the correlation was noticed the first time.
    expect(links[0]?.drawnAt).toBe(T0 + MINUTE);
  });

  it("folds a third room into the same event and keeps the original parent", async () => {
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + MINUTE, "0002");
    const thirdId = idAt(T0 + 2 * MINUTE, "0003");

    const { verdict, view } = await withSql("record-third-room", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      recordReport(
        sql,
        fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + MINUTE),
        T0 + MINUTE
      );
      const verdict = recordReport(
        sql,
        fleetReport(
          thirdId,
          "web",
          extractKeywords("checkout latency on the web tier"),
          T0 + 2 * MINUTE
        ),
        T0 + 2 * MINUTE
      );
      return { verdict, view: fleetView(sql, T0 + 2 * MINUTE) };
    });

    expect(verdict.correlated).toBe(true);
    expect(verdict.parentId).toBe(firstId);
    expect(verdict.relatedIncidentIds).toEqual([firstId, secondId]);
    expect(verdict.note).toContain("2 other open incidents");

    // Both of the third room's pairs point at the earlier member, so the whole
    // event hangs off one parent rather than forming a chain.
    expect(
      view.correlations.map((link) => `${link.parentId}->${link.childId}`).sort()
    ).toEqual(
      [
        `${firstId}->${secondId}`,
        `${firstId}->${thirdId}`,
        `${secondId}->${thirdId}`
      ].sort()
    );
  });

  it("answers the fleet view with every room, every open incident and every correlation", async () => {
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + MINUTE, "0002");
    const loneId = idAt(T0 + 3 * MINUTE, "0004");

    const view = await withSql("view-rooms-and-correlations", (sql) => {
      recordReport(sql, fleetReport(firstId, "storefront", CHECKOUT_EU, T0), T0);
      recordReport(
        sql,
        fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + MINUTE),
        T0 + MINUTE
      );
      recordReport(
        sql,
        fleetReport(
          loneId,
          "storefront",
          extractKeywords("search relevance regressed after reindex"),
          T0 + 3 * MINUTE
        ),
        T0 + 3 * MINUTE
      );
      return fleetView(sql, T0 + 4 * MINUTE);
    });

    expect(view.generatedAt).toBe(T0 + 4 * MINUTE);
    expect(view.rooms).toEqual([
      { room: "payments", openIncidents: 1 },
      { room: "storefront", openIncidents: 2 }
    ]);
    expect(view.openIncidents.map((i) => i.incidentId)).toEqual([
      firstId,
      secondId,
      loneId
    ]);
    // Keywords ride along, so a reader can check the arithmetic themselves.
    expect(view.openIncidents[0]?.keywords).toBe(CHECKOUT_EU);
    expect(view.correlations).toEqual([
      {
        parentId: firstId,
        childId: secondId,
        sharedKeywords: ["checkout", "latency"],
        drawnAt: T0 + MINUTE
      }
    ]);
  });

  it("answers an empty fleet without inventing a room", async () => {
    const view = await withSql("view-empty", (sql) => fleetView(sql, T0));
    expect(view).toEqual({
      generatedAt: T0,
      rooms: [],
      openIncidents: [],
      correlations: []
    });
  });
});

// ---------------------------------------------------------------------------
// 3. The Durable Object, over RPC
// ---------------------------------------------------------------------------

describe.skipIf(!commanderIsExported)("IncidentCommander over RPC", () => {
  const commander = () => {
    const namespace = env.IncidentCommander as DurableObjectNamespace;
    return namespace.get(
      namespace.idFromName("rpc-two-rooms")
    ) as DurableObjectStub<IncidentCommander>;
  };

  it("correlates across two rooms and answers the fleet view", async () => {
    const stub = commander();
    const firstId = idAt(T0, "0001");
    const secondId = idAt(T0 + MINUTE, "0002");

    const first = await stub.reportIncident(
      fleetReport(firstId, "storefront", CHECKOUT_EU, T0)
    );
    expect(first.correlated).toBe(false);

    const second = await stub.reportIncident(
      fleetReport(secondId, "payments", CHECKOUT_PAYMENTS, T0 + MINUTE)
    );
    expect(second.correlated).toBe(true);
    expect(second.parentId).toBe(firstId);

    const view: FleetView = await stub.getFleetView();
    expect(view.openIncidents.map((i) => i.incidentId)).toEqual([firstId, secondId]);
    expect(view.rooms.map((r) => r.room)).toEqual(["payments", "storefront"]);
    expect(view.correlations).toHaveLength(1);
    expect(view.generatedAt).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Small helpers, defined last so the tests above read top to bottom
// ---------------------------------------------------------------------------

async function openSetOf(instanceName: string) {
  return withSql(instanceName, (sql) => openIncidents(sql));
}

async function linksOf(instanceName: string) {
  return withSql(instanceName, (sql) => allCorrelations(sql));
}
