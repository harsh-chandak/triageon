/**
 * Semantic recall: the Vectorize-backed index, the in-memory one the suite
 * runs against, and the hybrid resolver that prefers meaning over wording and
 * falls back to the keyword scan when it cannot have it.
 *
 * This module is the only place in the repo that touches `env.VECTORIZE`.
 * Vectorize has no local implementation - exactly like Workers AI - so an
 * un-seamed call would make the whole suite need a Cloudflare account and a
 * network. The test pool runs with `remoteBindings: false`, which means
 * `env.VECTORIZE` is present and non-functional under test, so no test calls
 * it: `memoryRecall()` stands in, and it computes real cosine similarity so
 * the ranking is what is under test rather than a fixture.
 *
 * Semantic recall is additive, never a replacement. `resolveRecall` runs the
 * embedding and the vector search first and falls through to the keyword scan
 * when either fails or finds nothing. Embeddings need a network and a remote
 * binding; a LIKE over a Durable Object's SQLite needs neither, and on the
 * free plan a spent daily Workers AI allocation is an ordinary Tuesday.
 */
import type {
  Embedder,
  IncidentMemory,
  RecallHit,
  RecallIndex,
  Severity
} from "../shared/types.js";
import { isSeverity } from "../shared/types.js";

// ---------------------------------------------------------------------------
// What counts as a hit
// ---------------------------------------------------------------------------

/**
 * The cosine score below which a match is noise rather than a memory.
 *
 * Recorded as contract decision d-086. The number is not a percentage: the
 * bge-*-en-v1.5 family's own documentation puts the similarity distribution of
 * unrelated-to-related English text at roughly [0.6, 1] and treats about 0.8
 * as clearly similar, so a 0.5 cut-off would admit every pair of sentences in
 * the language. 0.75 sits clearly above that floor and just under the
 * clearly-similar mark, because an incident report is a 15-word jargon
 * fragment rather than a well-formed sentence and 0.8 on those recalls
 * nothing.
 *
 * It errs strict on purpose. A semantic result filtered to empty is the
 * resolver's no-hit case, so it falls through to keyword recall and the cost
 * of being too strict is a worse recall; the cost of being too loose is an
 * unrelated past resolution handed to the hypothesis prompt as a precedent,
 * which is how a triage invents a cause and tells an on-call human at 3am that
 * it has seen this before.
 */
export const RECALL_SCORE_THRESHOLD = 0.75;

/** Matches the keyword path's default so the two produce the same list length. */
export const DEFAULT_SEMANTIC_LIMIT = 5;

/**
 * Vectorize caps `topK` at 50 when the query asks for metadata or values, and
 * this one always asks for metadata.
 */
export const MAX_SEMANTIC_TOP_K = 50;

/**
 * A keyword hit carries this score.
 *
 * `RecallHit.score` is documented as a cosine similarity, and the keyword path
 * never computes one - there is no vector involved. Rather than invent a
 * number that looks like a cosine out of lexical overlap, the fallback path
 * reports 0 and `RecallResolution.source` is what tells a consumer the score
 * is not meaningful. A UI that sorted on it would get the keyword scan's own
 * order, which is already the right order.
 */
export const KEYWORD_HIT_SCORE = 0;

const clampLimit = (limit: number): number =>
  Math.min(Math.max(Math.trunc(limit) || DEFAULT_SEMANTIC_LIMIT, 1), MAX_SEMANTIC_TOP_K);

/**
 * The single place the threshold is applied.
 *
 * Both `RecallIndex` implementations route their results through here, which
 * is the point: a threshold enforced in two places is a threshold that will be
 * two different numbers after the next edit, and the symptom would be that the
 * suite and production disagree about what recall found.
 */
const isHit = (score: number): boolean =>
  Number.isFinite(score) && score >= RECALL_SCORE_THRESHOLD;

/**
 * Cosine similarity of two vectors, in [-1, 1] - and in practice in [0, 1] for
 * embeddings of real text, which is why `RecallHit.score` documents that range.
 *
 * Throws on a dimension mismatch rather than returning 0. A mismatch is not a
 * "not similar" answer, it is two different embedding configurations in one
 * process - a model swapped on one side, or the pooling warning in
 * src/llm/embeddings.ts come true - and silently scoring those 0 would look
 * exactly like a memory that genuinely did not match. The resolver catches it
 * and degrades to keywords, so surfacing it costs a recall rather than a
 * triage.
 */
export const cosineSimilarity = (a: readonly number[], b: readonly number[]): number => {
  if (a.length !== b.length) {
    throw new RangeError(
      `Cannot compare a ${a.length}-dimension vector with a ${b.length}-dimension one. ` +
        `Both sides of a recall must come from the same model and the same pooling.`
    );
  }
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  // A zero vector has no direction, so it has no angle to anything. Returning
  // 0 keeps the caller from propagating NaN through a sort, where it would
  // make the whole ranking order undefined rather than just that one row.
  if (aa === 0 || bb === 0) return 0;
  return dot / (Math.sqrt(aa) * Math.sqrt(bb));
};

// ---------------------------------------------------------------------------
// Vectorize
// ---------------------------------------------------------------------------

/**
 * The metadata a vector carries, so a recall hit needs no second read.
 *
 * Four short strings, far under the 10KiB per-vector limit. `room` comes from
 * the index rather than from `IncidentMemory`, which has no room field: there
 * is one IncidentAgent instance per chat room, so the room is a property of
 * whoever constructed the index, not of the memory being written.
 */
export type VectorizeRecallOptions = {
  /** The chat room this index is being used from, stored on every vector. */
  room?: string;
};

/**
 * Metadata values come back typed as `string | number | boolean | string[]` or
 * a nested record, because that is what Vectorize can hold. Anything that is
 * not a plain string is not something this app wrote.
 */
const metaString = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback;

/**
 * `RecallHit.severity` is required, so an unreadable one needs a value.
 *
 * sev3 is the safe direction: the severity on a recalled memory is context for
 * a hypothesis, and guessing low never talks anyone into waking someone up.
 * The alternative - dropping the hit - throws away a real memory over one bad
 * metadata field, which is worse.
 */
const metaSeverity = (value: unknown): Severity => (isSeverity(value) ? value : "sev3");

/**
 * The production recall index.
 *
 * `upsert`, never `insert`: the vector id is the incident id verbatim, so
 * remembering the same incident twice replaces its vector instead of either
 * failing (which `insert` does on a duplicate id) or leaving two vectors that
 * both match and crowd out a second real memory.
 */
export const vectorizeRecall = (
  index: VectorizeIndex,
  options: VectorizeRecallOptions = {}
): RecallIndex => ({
  async remember(memory, embedding) {
    await index.upsert([
      {
        id: memory.incidentId,
        values: embedding,
        metadata: {
          title: memory.title,
          severity: memory.severity,
          resolution: memory.resolution,
          room: options.room ?? ""
        }
      }
    ]);
  },

  async search(embedding, limit, excludeIncidentId) {
    const wanted = clampLimit(limit);
    // One extra slot, because the incident being triaged is usually already in
    // the index (it is remembered when it resolves, and a retried workflow
    // step re-runs this search) and is filtered out below.
    const topK = Math.min(wanted + 1, MAX_SEMANTIC_TOP_K);

    const result = await index.query(embedding, {
      topK,
      // "all" rather than "indexed": indexed metadata is subject to
      // truncation, and `resolution` is the one field a truncated version of
      // would be actively misleading in a hypothesis prompt.
      returnMetadata: "all"
    });

    // Excluding by `filter` would be one fewer slot of over-fetch, but metadata
    // filtering only works on fields the index was created with a metadata
    // index for, and `triageon-incident-memory` was created without any. A
    // filter on an unindexed field is not a silent no-op worth risking, and
    // dropping one id from at most 50 rows in the isolate costs nothing.
    const hits: RecallHit[] = [];
    for (const match of result.matches) {
      if (excludeIncidentId !== undefined && match.id === excludeIncidentId) continue;
      if (!isHit(match.score)) continue;
      const meta: Record<string, unknown> = match.metadata ?? {};
      hits.push({
        incidentId: match.id,
        score: match.score,
        title: metaString(meta.title, match.id),
        severity: metaSeverity(meta.severity),
        resolution: metaString(meta.resolution, "")
      });
      if (hits.length === wanted) break;
    }
    return hits;
  }
});

// ---------------------------------------------------------------------------
// In memory
// ---------------------------------------------------------------------------

export type MemoryRecallIndex = RecallIndex & {
  /** How many incidents are remembered. An upsert must not change this. */
  readonly size: number;
  /** The stored vector for an incident, or undefined. */
  vectorOf(incidentId: string): number[] | undefined;
};

/**
 * The offline recall index, and the reason no test needs `env.VECTORIZE`.
 *
 * It is a real implementation, not a stub: `search` embeds nothing but it does
 * score every remembered vector with the same `cosineSimilarity` the whole
 * module uses, applies the same threshold through the same helper, and sorts
 * with the same tie-break as the keyword path in store.ts (newest first, then
 * id, so the order is total and a test cannot pass because two equal scores
 * happened to come back in a helpful order). A canned list would have left the
 * ranking - the only interesting part - untested.
 */
export const memoryRecall = (): MemoryRecallIndex => {
  const remembered = new Map<string, { memory: IncidentMemory; embedding: number[] }>();

  return {
    get size() {
      return remembered.size;
    },

    vectorOf(incidentId) {
      const entry = remembered.get(incidentId);
      return entry === undefined ? undefined : [...entry.embedding];
    },

    async remember(memory, embedding) {
      // Keyed by incident id, so remembering the same incident twice replaces
      // it - the same upsert semantics the Vectorize path gets from using the
      // incident id as the vector id. A copy, because a caller that reuses and
      // mutates its buffer must not silently rewrite history.
      remembered.set(memory.incidentId, { memory, embedding: [...embedding] });
    },

    async search(embedding, limit, excludeIncidentId) {
      const wanted = clampLimit(limit);
      const scored: { hit: RecallHit; createdAt: number }[] = [];

      for (const { memory, embedding: stored } of remembered.values()) {
        if (memory.incidentId === excludeIncidentId) continue;
        const score = cosineSimilarity(embedding, stored);
        if (!isHit(score)) continue;
        scored.push({
          hit: {
            incidentId: memory.incidentId,
            score,
            title: memory.title,
            severity: memory.severity,
            resolution: memory.resolution
          },
          createdAt: memory.createdAt
        });
      }

      scored.sort(
        (x, y) =>
          y.hit.score - x.hit.score ||
          y.createdAt - x.createdAt ||
          x.hit.incidentId.localeCompare(y.hit.incidentId)
      );
      return scored.slice(0, wanted).map((s) => s.hit);
    }
  };
};

// ---------------------------------------------------------------------------
// The hybrid resolver
// ---------------------------------------------------------------------------

/** Which path produced the hits. */
export type RecallSource = "semantic" | "keyword";

/**
 * The keyword scan, injected rather than imported.
 *
 * `recallSimilar` in store.ts takes the Agent's `this.sql` tag as its first
 * argument, so importing it here would drag a Durable Object into every call
 * site and into every test of this resolver. A callback keeps the fallback
 * path a one-line closure at the agent - `(report, exclude, limit) =>
 * recallSimilar(this.sql, report, exclude, limit)` - and keeps this module
 * testable with no storage at all.
 */
export type KeywordRecall = (
  report: string,
  excludeIncidentId: string | undefined,
  limit: number
) => IncidentMemory[] | Promise<IncidentMemory[]>;

export type RecallResolution = {
  hits: RecallHit[];
  source: RecallSource;
  /**
   * Set only when the semantic path FAILED, never when it simply found
   * nothing. The bound convention says a semantic failure is recorded as an
   * error timeline event and degrades the step; finding no memory is not a
   * failure and must not be written to the timeline as one, or every triage of
   * a genuinely novel incident would report an error.
   */
  error?: string;
};

export type ResolveRecallOptions = {
  embedder: Embedder;
  index: RecallIndex;
  /** The on-call human's report, verbatim - the thing being matched against. */
  report: string;
  /** The incident being triaged, so it cannot recall itself. */
  excludeIncidentId?: string;
  limit?: number;
  keywordRecall: KeywordRecall;
};

const toHit = (memory: IncidentMemory, score: number): RecallHit => ({
  incidentId: memory.incidentId,
  score,
  title: memory.title,
  severity: memory.severity,
  resolution: memory.resolution
});

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Recall past incidents: by meaning if that is available, by keyword if it is
 * not.
 *
 * Never throws. A recall step that failed the triage would make the memory
 * component the most fragile part of the app rather than the most additive
 * one, so every failure here becomes a `source: "keyword"` resolution with an
 * `error` for the timeline. If the keyword scan fails too, the result is no
 * hits and both reasons - the triage continues with no remembered precedent,
 * which is the same state as a first-ever incident.
 */
export const resolveRecall = async (
  options: ResolveRecallOptions
): Promise<RecallResolution> => {
  const { embedder, index, report, excludeIncidentId, keywordRecall } = options;
  const limit = clampLimit(options.limit ?? DEFAULT_SEMANTIC_LIMIT);

  // A blank report has nothing to match on either way. Short-circuited before
  // the embedder so a stray empty message does not spend a neuron, and because
  // what Workers AI does with empty input is not documented.
  if (report.trim() === "") return { hits: [], source: "keyword" };

  let semanticError: string | undefined;
  try {
    const vector = await embedder.embed(report);
    const hits = await index.search(vector, limit, excludeIncidentId);
    if (hits.length > 0) return { hits, source: "semantic" };
    // Zero hits is not an error. Fall through to keywords: a LIKE match can
    // still find the incident whose report shares a product name, which is a
    // real recall the threshold refused.
  } catch (error) {
    semanticError = `Semantic recall unavailable: ${messageOf(error)}`;
  }

  try {
    const memories = await keywordRecall(report, excludeIncidentId, limit);
    return {
      hits: memories.slice(0, limit).map((m) => toHit(m, KEYWORD_HIT_SCORE)),
      source: "keyword",
      ...(semanticError === undefined ? {} : { error: semanticError })
    };
  } catch (error) {
    // The store's reads are specified never to throw, so reaching here means
    // the storage itself is unavailable. Still not fatal: recall is additive.
    const keywordError = `Keyword recall failed too: ${messageOf(error)}`;
    return {
      hits: [],
      source: "keyword",
      error: semanticError === undefined ? keywordError : `${semanticError} ${keywordError}`
    };
  }
};
