/**
 * The semantic unit: the embedding seam, the two recall indexes, and the
 * hybrid resolver.
 *
 * NOTHING HERE TOUCHES `env.AI` OR `env.VECTORIZE`, and that is not a
 * nicety - both are remote-only bindings and the pool runs with
 * `remoteBindings: false`, so they exist in `env` and do not work. A test that
 * reached for either would fail on a machine with no Cloudflare account, which
 * is every machine a reviewer will clone this on. `workersAiEmbedder` is
 * exercised against a hand-written object shaped like `Ai`, and
 * `vectorizeRecall` against one shaped like `VectorizeIndex`, which is the
 * whole reason those two take their binding as a parameter.
 *
 * The centre of this file is the ranking, not the plumbing: `memoryRecall`
 * computes real cosine similarity, so the tests below assert that a report
 * close in MEANING and sharing no words outranks one sharing a word and
 * meaning something else - and they assert the premise too, with the repo's
 * own keyword tokenizer, so "shares no words" is checked rather than claimed.
 */
import { describe, expect, it } from "vitest";

import type { IncidentMemory, RecallHit, Severity } from "../src/shared/types.js";
import { keywordTokens, extractKeywords } from "../src/shared/keywords.js";
import { UpstreamFailedError } from "../src/llm/errors.js";
import {
  DEFAULT_EMBEDDING_MODEL_ID,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_POOLING,
  MAX_EMBEDDING_INPUT_CHARS,
  scriptedEmbedder,
  truncateForEmbedding,
  workersAiEmbedder
} from "../src/llm/embeddings.js";
import {
  KEYWORD_HIT_SCORE,
  MAX_SEMANTIC_TOP_K,
  RECALL_SCORE_THRESHOLD,
  cosineSimilarity,
  memoryRecall,
  resolveRecall,
  vectorizeRecall
} from "../src/memory/semantic.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Three reports and one query, chosen so the interesting case is unavoidable.
 *
 * - QUERY and SAME_MEANING are both a database incident and share NO word.
 * - QUERY and SAME_WORD share exactly one word, "pool", and are about
 *   different subsystems: a connection pool and a worker thread pool.
 *
 * A keyword scan ranks SAME_WORD first and never finds SAME_MEANING at all.
 * Semantic recall has to do the opposite, and the premise test below proves
 * the word overlap really is what is claimed before anything else runs.
 */
const QUERY = "postgres connection pool exhausted and queries are hanging";
const SAME_MEANING = "primary replica stopped accepting writes, sessions piled up";
const SAME_WORD = "worker thread pool saturated in the image resizer";
const UNRELATED = "checkout is throwing errors when a card is charged";

let clock = 1_767_000_000_000;

const memoryOf = (
  incidentId: string,
  report: string,
  severity: Severity = "sev2"
): IncidentMemory => ({
  incidentId,
  title: report.slice(0, 40),
  severity,
  keywords: extractKeywords(report),
  resolution: `resolved: ${incidentId}`,
  createdAt: (clock += 1000)
});

const ids = (hits: readonly RecallHit[]): string[] => hits.map((h) => h.incidentId);

/** A `remember` + `search` pair sharing one embedder, as a call site would. */
const indexWith = async (...reports: [string, string][]) => {
  const embedder = scriptedEmbedder();
  const index = memoryRecall();
  for (const [id, report] of reports) {
    await index.remember(memoryOf(id, report), await embedder.embed(report));
  }
  return { embedder, index };
};

// ---------------------------------------------------------------------------
// The premise the acceptance criterion rests on
// ---------------------------------------------------------------------------

describe("the fixtures", () => {
  it("gives the semantically close report no word in common with the query", () => {
    const query = new Set(keywordTokens(QUERY));
    const shared = keywordTokens(SAME_MEANING).filter((t) => query.has(t));
    // If this ever fails the ranking tests below have stopped testing what
    // they say they test, and they would still pass.
    expect(shared).toEqual([]);
  });

  it("gives the semantically distant report a word in common with the query", () => {
    const query = new Set(keywordTokens(QUERY));
    expect(keywordTokens(SAME_WORD).filter((t) => query.has(t))).toEqual(["pool"]);
  });
});

// ---------------------------------------------------------------------------
// cosineSimilarity
// ---------------------------------------------------------------------------

describe("cosineSimilarity", () => {
  it("scores a vector against itself as 1 and an orthogonal one as 0", () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 12);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 12);
    expect(cosineSimilarity([3, 4], [6, 8])).toBeCloseTo(1, 12);
  });

  it("refuses to compare vectors of different lengths", () => {
    // Not a "not similar" answer: this is two embedding configurations in one
    // process, which is the silent failure the pooling decision is about.
    expect(() => cosineSimilarity([1, 0], [1, 0, 0])).toThrow(RangeError);
    expect(() => cosineSimilarity(new Array(768).fill(0), new Array(384).fill(0))).toThrow(
      /768-dimension vector with a 384-dimension one/
    );
  });

  it("scores a zero vector as 0 rather than NaN", () => {
    expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// scriptedEmbedder
// ---------------------------------------------------------------------------

describe("scriptedEmbedder", () => {
  it("produces a unit vector of the real dimension count", async () => {
    const vector = await scriptedEmbedder().embed(QUERY);
    expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(cosineSimilarity(vector, vector)).toBeCloseTo(1, 12);
    const norm = Math.sqrt(vector.reduce((s, v) => s + v * v, 0));
    expect(norm).toBeCloseTo(1, 12);
  });

  it("is deterministic across instances, so a score never depends on test order", async () => {
    expect(await scriptedEmbedder().embed(QUERY)).toEqual(
      await scriptedEmbedder().embed(QUERY)
    );
  });

  it("puts two reports about one subsystem close together without a shared word", async () => {
    const embedder = scriptedEmbedder();
    const close = cosineSimilarity(
      await embedder.embed(QUERY),
      await embedder.embed(SAME_MEANING)
    );
    const shallow = cosineSimilarity(
      await embedder.embed(QUERY),
      await embedder.embed(SAME_WORD)
    );
    const none = cosineSimilarity(
      await embedder.embed(QUERY),
      await embedder.embed(UNRELATED)
    );
    expect(close).toBeGreaterThan(RECALL_SCORE_THRESHOLD);
    expect(shallow).toBeLessThan(RECALL_SCORE_THRESHOLD);
    expect(none).toBeLessThan(shallow);
    expect(embedder.calls).toHaveLength(6);
  });

  it("returns the zero vector for text with no words at all", async () => {
    const vector = await scriptedEmbedder().embed("   \n  ");
    expect(vector.every((v) => v === 0)).toBe(true);
  });

  it("records the call even when it is scripted to fail", async () => {
    const embedder = scriptedEmbedder({ failWhen: (t) => t.includes("postgres") });
    await expect(embedder.embed(QUERY)).rejects.toThrow(UpstreamFailedError);
    await expect(embedder.embed(UNRELATED)).resolves.toHaveLength(EMBEDDING_DIMENSIONS);
    expect(embedder.calls).toEqual([QUERY, UNRELATED]);
  });
});

// ---------------------------------------------------------------------------
// workersAiEmbedder - against a fake `Ai`, never env.AI
// ---------------------------------------------------------------------------

type AiCall = { model: string; inputs: { text: string | string[]; pooling: string } };

const fakeAi = (reply: (call: AiCall) => unknown) => {
  const calls: AiCall[] = [];
  const ai = {
    async run(model: string, inputs: { text: string | string[]; pooling: string }) {
      const call = { model, inputs };
      calls.push(call);
      return reply(call);
    }
  };
  return { ai: ai as unknown as Ai, calls };
};

const vector768 = (fill = 0.1): number[] => new Array(EMBEDDING_DIMENSIONS).fill(fill);

describe("workersAiEmbedder", () => {
  it("calls the bound model with pooling cls stated explicitly", async () => {
    const { ai, calls } = fakeAi(() => ({
      shape: [1, EMBEDDING_DIMENSIONS],
      data: [vector768()]
    }));

    const vector = await workersAiEmbedder(ai).embed("the queue is backed up");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe(DEFAULT_EMBEDDING_MODEL_ID);
    // The one assertion in this file that protects against a silent, total
    // loss of recall quality: a stored vector and a query vector pooled
    // differently still rank, they just rank meaninglessly.
    expect(calls[0]?.inputs.pooling).toBe(EMBEDDING_POOLING);
    expect(calls[0]?.inputs.pooling).toBe("cls");
    expect(typeof calls[0]?.inputs.text).toBe("string");
    expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("reads the vector out of data[0]", async () => {
    const first = vector768(0.5);
    const { ai } = fakeAi(() => ({
      shape: [2, EMBEDDING_DIMENSIONS],
      data: [first, vector768(0.9)]
    }));
    expect(await workersAiEmbedder(ai).embed("x")).toEqual(first);
  });

  it("truncates input past the character budget instead of trusting the service", async () => {
    const long = "connection pool ".repeat(500);
    const { ai, calls } = fakeAi(() => ({ data: [vector768()] }));

    await workersAiEmbedder(ai).embed(long);

    const sent = calls[0]?.inputs.text;
    expect(typeof sent).toBe("string");
    expect((sent as string).length).toBeLessThanOrEqual(MAX_EMBEDDING_INPUT_CHARS);
    expect(truncateForEmbedding(long)).toBe(sent);
    // A log line with no spaces must still be cut, not dropped.
    expect(truncateForEmbedding("x".repeat(5000))).toHaveLength(MAX_EMBEDDING_INPUT_CHARS);
  });

  it("fails upstream when the vector is the wrong length for the index", async () => {
    const { ai } = fakeAi(() => ({ data: [new Array(384).fill(0.1)] }));
    await expect(workersAiEmbedder(ai).embed("x")).rejects.toThrow(
      /returned 384 dimensions, but the index is fixed at 768/
    );
  });

  it("fails upstream when the response holds no vector", async () => {
    for (const bad of [null, "text", {}, { data: [] }, { data: [["a"]] }, { data: [[1, NaN]] }]) {
      const { ai } = fakeAi(() => bad);
      await expect(workersAiEmbedder(ai).embed("x")).rejects.toThrow(UpstreamFailedError);
    }
  });

  it("fails upstream when the call outlives its deadline", async () => {
    const { ai } = fakeAi(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ data: [vector768()] }), 60)
        )
    );
    await expect(
      workersAiEmbedder(ai, DEFAULT_EMBEDDING_MODEL_ID, { timeoutMs: 1 }).embed("x")
    ).rejects.toThrow(/did not return an embedding within 1ms/);
  });
});

// ---------------------------------------------------------------------------
// memoryRecall - the ranking itself
// ---------------------------------------------------------------------------

describe("memoryRecall", () => {
  it("ranks a report close in meaning above one that only shares a word", async () => {
    const { embedder, index } = await indexWith(
      ["inc_a_0001", SAME_MEANING],
      ["inc_b_0002", SAME_WORD]
    );

    const hits = await index.search(await embedder.embed(QUERY), 5);

    // The shared-word incident is not merely second: its cosine is below the
    // threshold, so it is not a recall hit at all.
    expect(ids(hits)).toEqual(["inc_a_0001"]);
    expect(hits[0]?.score).toBeGreaterThan(RECALL_SCORE_THRESHOLD);
    expect(hits[0]?.resolution).toBe("resolved: inc_a_0001");
    expect(hits[0]?.title).toBe(SAME_MEANING.slice(0, 40));
  });

  it("scores with real cosine similarity, not a canned rank", async () => {
    const { embedder, index } = await indexWith(
      ["inc_a_0001", SAME_MEANING],
      ["inc_b_0002", SAME_MEANING]
    );

    const query = await embedder.embed(QUERY);
    const hits = await index.search(query, 5);
    const expected = cosineSimilarity(query, await embedder.embed(SAME_MEANING));

    // Computed independently and compared to 12 decimal places: a stub that
    // returned a plausible-looking list could not survive this.
    expect(hits).toHaveLength(2);
    expect(hits[0]?.score).toBeCloseTo(expected, 12);
    expect(hits[0]?.score).toBeCloseTo(0.9474, 3);
  });

  it("drops everything below the threshold rather than returning the best of a bad set", async () => {
    const { embedder, index } = await indexWith(
      ["inc_b_0002", SAME_WORD],
      ["inc_c_0003", UNRELATED]
    );
    expect(await index.search(await embedder.embed(QUERY), 5)).toEqual([]);

    // ...and the same index does return them for a query they actually match.
    const forWorkers = await index.search(await embedder.embed(SAME_WORD), 5);
    expect(ids(forWorkers)).toEqual(["inc_b_0002"]);
  });

  it("orders by score descending", async () => {
    const { embedder, index } = await indexWith(
      ["inc_near_001", "the postgres replica is lagging"],
      ["inc_exact_01", QUERY]
    );
    const hits = await index.search(await embedder.embed(QUERY), 5);
    expect(ids(hits)).toEqual(["inc_exact_01", "inc_near_001"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it("breaks a score tie with the newer incident first", async () => {
    const embedder = scriptedEmbedder();
    const index = memoryRecall();
    const vector = await embedder.embed(SAME_MEANING);
    const older = memoryOf("inc_old_0001", SAME_MEANING);
    const newer = memoryOf("inc_new_0002", SAME_MEANING);
    // Inserted oldest-last so a passing result cannot be insertion order.
    await index.remember(newer, vector);
    await index.remember(older, vector);

    const hits = await index.search(await embedder.embed(QUERY), 5);
    expect(hits[0]?.score).toBeCloseTo(hits[1]!.score, 12);
    expect(ids(hits)).toEqual(["inc_new_0002", "inc_old_0001"]);
  });

  it("upserts when the same incident is remembered twice", async () => {
    const embedder = scriptedEmbedder();
    const index = memoryRecall();
    const memory = memoryOf("inc_same_001", SAME_WORD);

    await index.remember(memory, await embedder.embed(SAME_WORD));
    expect(index.size).toBe(1);
    expect(await index.search(await embedder.embed(QUERY), 5)).toEqual([]);

    // Same incident id, re-remembered with a corrected report.
    await index.remember(
      { ...memory, resolution: "resolved: second time" },
      await embedder.embed(SAME_MEANING)
    );

    expect(index.size).toBe(1);
    const hits = await index.search(await embedder.embed(QUERY), 5);
    expect(ids(hits)).toEqual(["inc_same_001"]);
    expect(hits[0]?.resolution).toBe("resolved: second time");
    expect(index.vectorOf("inc_same_001")).toEqual(await embedder.embed(SAME_MEANING));
  });

  it("keeps its own copy of a vector the caller may reuse", async () => {
    const embedder = scriptedEmbedder();
    const index = memoryRecall();
    const vector = await embedder.embed(SAME_MEANING);

    await index.remember(memoryOf("inc_copy_001", SAME_MEANING), vector);
    vector.fill(0);

    const hits = await index.search(await embedder.embed(QUERY), 5);
    expect(ids(hits)).toEqual(["inc_copy_001"]);
  });

  it("never recalls the incident being triaged", async () => {
    const { embedder, index } = await indexWith(
      ["inc_self_001", QUERY],
      ["inc_past_002", SAME_MEANING]
    );
    const hits = await index.search(await embedder.embed(QUERY), 5, "inc_self_001");
    expect(ids(hits)).toEqual(["inc_past_002"]);
  });

  it("honours the limit and refuses a nonsense one", async () => {
    const { embedder, index } = await indexWith(
      ["inc_a_0001", SAME_MEANING],
      ["inc_b_0002", "the postgres replica is lagging"],
      ["inc_c_0003", QUERY]
    );
    const query = await embedder.embed(QUERY);

    expect(await index.search(query, 1)).toHaveLength(1);
    expect(await index.search(query, 3)).toHaveLength(3);
    expect(await index.search(query, 0)).toHaveLength(3); // falls back to the default
    expect(await index.search(query, -4)).toHaveLength(1); // clamped up to 1
  });

  it("propagates a dimension mismatch instead of scoring it 0", async () => {
    const index = memoryRecall();
    await index.remember(memoryOf("inc_dim_0001", SAME_MEANING), new Array(768).fill(0.1));
    await expect(index.search(new Array(384).fill(0.1), 5)).rejects.toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// vectorizeRecall - against a fake VectorizeIndex, never env.VECTORIZE
// ---------------------------------------------------------------------------

type FakeMatch = {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
};

const fakeVectorize = (matches: FakeMatch[] = []) => {
  const upserts: unknown[][] = [];
  const inserts: unknown[][] = [];
  const queries: { vector: number[]; options?: Record<string, unknown> }[] = [];
  const index = {
    async upsert(vectors: unknown[]) {
      upserts.push(vectors);
      return { ids: [], count: vectors.length };
    },
    async insert(vectors: unknown[]) {
      inserts.push(vectors);
      return { ids: [], count: vectors.length };
    },
    async query(vector: number[], options?: Record<string, unknown>) {
      queries.push({ vector, options });
      return { matches, count: matches.length };
    }
  };
  return { index: index as unknown as VectorizeIndex, upserts, inserts, queries };
};

describe("vectorizeRecall", () => {
  it("upserts under the incident id so re-remembering replaces rather than duplicates", async () => {
    const { index, upserts, inserts } = fakeVectorize();
    const memory = memoryOf("inc_m4k2p1_9f3a", SAME_MEANING, "sev1");

    await vectorizeRecall(index, { room: "payments" }).remember(memory, [0.1, 0.2]);

    expect(inserts).toEqual([]); // insert() throws on a duplicate id; upsert does not
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toEqual([
      {
        id: "inc_m4k2p1_9f3a",
        values: [0.1, 0.2],
        metadata: {
          title: memory.title,
          severity: "sev1",
          resolution: memory.resolution,
          room: "payments"
        }
      }
    ]);
  });

  it("asks for full metadata and one slot more than it needs", async () => {
    const { index, queries } = fakeVectorize();
    await vectorizeRecall(index).search([0.1], 3);
    expect(queries[0]?.options).toEqual({ topK: 4, returnMetadata: "all" });
  });

  it("never asks for more than Vectorize allows with metadata", async () => {
    const { index, queries } = fakeVectorize();
    await vectorizeRecall(index).search([0.1], 10_000);
    expect(queries[0]?.options?.topK).toBe(MAX_SEMANTIC_TOP_K);
  });

  it("drops the triaged incident and every below-threshold match", async () => {
    const { index } = fakeVectorize([
      { id: "inc_self_001", score: 0.99, metadata: { title: "self" } },
      {
        id: "inc_hit_0002",
        score: 0.88,
        metadata: { title: "pool exhausted", severity: "sev2", resolution: "raised the cap" }
      },
      { id: "inc_noise_03", score: RECALL_SCORE_THRESHOLD - 0.001, metadata: {} }
    ]);

    const hits = await vectorizeRecall(index).search([0.1], 5, "inc_self_001");

    expect(hits).toEqual([
      {
        incidentId: "inc_hit_0002",
        score: 0.88,
        title: "pool exhausted",
        severity: "sev2",
        resolution: "raised the cap"
      }
    ]);
  });

  it("keeps a hit whose metadata is unusable rather than losing the memory", async () => {
    const { index } = fakeVectorize([
      { id: "inc_bad_0001", score: 0.9, metadata: { severity: "SEV-1", title: 42 } },
      { id: "inc_none_002", score: 0.8 }
    ]);

    const hits = await vectorizeRecall(index).search([0.1], 5);

    // sev3 is the safe default: a bad metadata field must not talk anyone into
    // waking someone up, and the id stands in for a missing title so the hit
    // is still identifiable in a timeline.
    expect(hits.map((h) => [h.incidentId, h.severity, h.title, h.resolution])).toEqual([
      ["inc_bad_0001", "sev3", "inc_bad_0001", ""],
      ["inc_none_002", "sev3", "inc_none_002", ""]
    ]);
  });

  it("stops at the requested limit even when Vectorize returns the extra slot", async () => {
    const { index } = fakeVectorize([
      { id: "inc_1", score: 0.95 },
      { id: "inc_2", score: 0.9 },
      { id: "inc_3", score: 0.85 }
    ]);
    expect(ids(await vectorizeRecall(index).search([0.1], 2))).toEqual(["inc_1", "inc_2"]);
  });
});

// ---------------------------------------------------------------------------
// resolveRecall - the hybrid
// ---------------------------------------------------------------------------

const keywordFixture = (...memories: IncidentMemory[]) => {
  const calls: { report: string; exclude: string | undefined; limit: number }[] = [];
  const keywordRecall = async (
    report: string,
    exclude: string | undefined,
    limit: number
  ) => {
    calls.push({ report, exclude, limit });
    return memories;
  };
  return { keywordRecall, calls };
};

describe("resolveRecall", () => {
  it("prefers the semantic path when it finds something", async () => {
    const { embedder, index } = await indexWith(["inc_past_001", SAME_MEANING]);
    const { keywordRecall, calls } = keywordFixture(memoryOf("inc_kw_0001", SAME_WORD));

    const result = await resolveRecall({
      embedder,
      index,
      report: QUERY,
      excludeIncidentId: "inc_now_0001",
      keywordRecall
    });

    expect(result.source).toBe("semantic");
    expect(result.error).toBeUndefined();
    expect(ids(result.hits)).toEqual(["inc_past_001"]);
    expect(result.hits[0]?.score).toBeGreaterThan(RECALL_SCORE_THRESHOLD);
    // The keyword scan is not merely ignored - it is never run, which is the
    // difference between a fallback and a second query every triage pays for.
    expect(calls).toEqual([]);
  });

  it("falls back to keywords when the embedder throws, and says why", async () => {
    const { index } = await indexWith(["inc_past_001", SAME_MEANING]);
    const { keywordRecall, calls } = keywordFixture(memoryOf("inc_kw_0001", SAME_WORD));

    const result = await resolveRecall({
      embedder: scriptedEmbedder({ failWhen: () => true }),
      index,
      report: QUERY,
      excludeIncidentId: "inc_now_0001",
      limit: 4,
      keywordRecall
    });

    expect(result.source).toBe("keyword");
    expect(result.error).toMatch(/Semantic recall unavailable/);
    expect(ids(result.hits)).toEqual(["inc_kw_0001"]);
    // No cosine was computed, so the hit does not claim one.
    expect(result.hits[0]?.score).toBe(KEYWORD_HIT_SCORE);
    expect(calls).toEqual([{ report: QUERY, exclude: "inc_now_0001", limit: 4 }]);
  });

  it("falls back to keywords when the index itself throws", async () => {
    const { keywordRecall } = keywordFixture(memoryOf("inc_kw_0001", SAME_WORD));
    const result = await resolveRecall({
      embedder: scriptedEmbedder(),
      index: {
        remember: async () => undefined,
        search: async () => {
          throw new Error("VECTORIZE_UNAVAILABLE");
        }
      },
      report: QUERY,
      keywordRecall
    });

    expect(result.source).toBe("keyword");
    expect(result.error).toMatch(/VECTORIZE_UNAVAILABLE/);
    expect(ids(result.hits)).toEqual(["inc_kw_0001"]);
  });

  it("falls back without an error when the semantic path simply found nothing", async () => {
    // A genuinely novel incident is not a failure, and writing one to the
    // timeline as an error would mean every first-of-its-kind incident reports
    // a broken embedder.
    const { embedder, index } = await indexWith(["inc_other_01", UNRELATED]);
    const { keywordRecall, calls } = keywordFixture(memoryOf("inc_kw_0001", SAME_WORD));

    const result = await resolveRecall({ embedder, index, report: QUERY, keywordRecall });

    expect(result.source).toBe("keyword");
    expect(result.error).toBeUndefined();
    expect(ids(result.hits)).toEqual(["inc_kw_0001"]);
    expect(calls).toHaveLength(1);
  });

  it("returns no hits, and never throws, when both paths fail", async () => {
    const result = await resolveRecall({
      embedder: scriptedEmbedder({ failWhen: () => true }),
      index: memoryRecall(),
      report: QUERY,
      keywordRecall: () => {
        throw new Error("STORAGE_GONE");
      }
    });

    expect(result.hits).toEqual([]);
    expect(result.source).toBe("keyword");
    expect(result.error).toMatch(/Semantic recall unavailable/);
    expect(result.error).toMatch(/STORAGE_GONE/);
  });

  it("spends nothing on a blank report", async () => {
    const embedder = scriptedEmbedder();
    const { keywordRecall, calls } = keywordFixture(memoryOf("inc_kw_0001", SAME_WORD));

    const result = await resolveRecall({
      embedder,
      index: memoryRecall(),
      report: "   \n\t ",
      keywordRecall
    });

    expect(result).toEqual({ hits: [], source: "keyword" });
    expect(embedder.calls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("caps the keyword fallback at the limit it was given", async () => {
    const many = [1, 2, 3, 4, 5, 6, 7].map((n) => memoryOf(`inc_kw_000${n}`, SAME_WORD));
    const { keywordRecall } = keywordFixture(...many);

    const result = await resolveRecall({
      embedder: scriptedEmbedder({ failWhen: () => true }),
      index: memoryRecall(),
      report: QUERY,
      limit: 2,
      keywordRecall
    });

    expect(result.hits).toHaveLength(2);
  });
});
