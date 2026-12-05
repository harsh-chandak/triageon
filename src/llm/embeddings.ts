/**
 * The embedding seam: text in, a 768-dimension vector out.
 *
 * Separate from `TriageModel` in model.ts on purpose. An embedding call is not
 * a completion - it takes no system prompt, returns no text, and is billed and
 * rate-limited on its own model - so widening `complete()` to cover it would
 * have meant a request type where half the fields are ignored. Same discipline
 * though: nothing outside this file calls `env.AI` for an embedding, because
 * the AI binding has no local implementation and the suite is configured with
 * `remoteBindings: false` so that a fresh clone needs no Cloudflare account.
 *
 * `scriptedEmbedder()` is the offline stand-in. It is not a stub that returns
 * a fixed vector: it maps a small fixed vocabulary onto orthogonal axes, so a
 * test can write two reports that share no words and still land on the same
 * axis. That is what lets tests/semantic.test.ts assert on ranking - "closer
 * in meaning outranks closer in wording" - rather than on a canned list.
 */
import type { Embedder } from "../shared/types.js";
import { UpstreamFailedError } from "./errors.js";
// Only `cleanToken` is borrowed, and only to normalise one token. The scripted
// embedder does NOT use `keywordTokens`: that is the recall tokenizer, and it
// applies a stop list and the MAX_KEYWORDS cap, both of which would throw away
// words an embedder has to see. Reusing just the cleaning rule keeps dots and
// hyphens ("eu-west-1", "api.example.com") intact the same way everywhere
// without this file inventing a rival normaliser.
import { cleanToken } from "../shared/keywords.js";

/**
 * The bound embedding model id. 768 output dimensions, which is what the
 * Vectorize index was created for, and a 512-token input ceiling.
 *
 * As with DEFAULT_MODEL_ID this is the only occurrence of the string in
 * `src/`, so swapping models is a one-line change - and swapping it is a
 * breaking change, because the index's dimension count is fixed at creation.
 */
export const DEFAULT_EMBEDDING_MODEL_ID = "@cf/baai/bge-base-en-v1.5";

/**
 * Fixed by the model and, separately, by the index: `triageon-incident-memory`
 * was created with 768 dimensions and cosine distance, neither of which can be
 * changed afterwards. Checked on every embedding rather than trusted, because
 * a wrong-length vector reaches Vectorize as an opaque upsert error instead of
 * something that names the model that produced it.
 */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * Bound: pooling is ALWAYS "cls", and always passed explicitly.
 *
 * The model card recommends `cls` for accuracy and warns that embeddings
 * produced with different pooling methods are not comparable. That warning is
 * the whole reason this is a constant rather than a per-call option: a stored
 * vector pooled one way and a query vector pooled the other still produce a
 * number, still rank, and still return hits - the hits are just meaningless.
 * Nothing fails, nothing logs, and recall quality silently goes to noise.
 * Writing it out at every call site means a change to it shows up in a diff.
 */
export const EMBEDDING_POOLING = "cls" as const;

/** The model's documented input ceiling. Longer input is truncated, not sent. */
export const MAX_EMBEDDING_INPUT_TOKENS = 512;

/**
 * The character budget that stands in for that token ceiling.
 *
 * Deliberately pessimistic at three characters per token rather than the usual
 * four-character rule of thumb: incident reports are full of the things that
 * tokenize worst - stack frames, `eu-west-1`, `api.example.com`, hex ids - and
 * a WordPiece vocabulary shreds those into several tokens each. Truncating
 * here rather than relying on the service is what makes the behaviour the same
 * every time: what Workers AI does with over-long input is not documented, so
 * it is not something to build recall on.
 */
export const MAX_EMBEDDING_INPUT_CHARS = MAX_EMBEDDING_INPUT_TOKENS * 3;

/**
 * Per-call deadline. Embeddings are on the critical path of a triage step, and
 * `ai.run()` has no deadline of its own, so the seam enforces one - the same
 * reason model.ts does.
 */
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 20_000;

/**
 * Cut over-long text to the character budget, at a word boundary when there is
 * one in reach, so a truncated report does not end mid-token.
 */
export const truncateForEmbedding = (text: string): string => {
  if (text.length <= MAX_EMBEDDING_INPUT_CHARS) return text;
  const cut = text.slice(0, MAX_EMBEDDING_INPUT_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  // Only honour the word boundary if it is near the end; a report with no
  // spaces at all (a pasted log line) would otherwise be cut to nothing.
  return lastSpace > MAX_EMBEDDING_INPUT_CHARS * 0.8 ? cut.slice(0, lastSpace) : cut;
};

/**
 * The one `ai.run()` shape this seam uses.
 *
 * The generated `Ai.run` is overloaded per literal model id and its declared
 * output for this model is a union. Narrowing once, here, is what keeps the
 * rest of the file free of casts - and `vectorOf` below is what makes the
 * narrowing honest instead of a hope.
 */
type EmbeddingRun = (
  model: string,
  inputs: { text: string | string[]; pooling: "cls" | "mean" }
) => Promise<unknown>;

/**
 * Pull the vector out of whatever `ai.run()` resolved to.
 *
 * The documented response is `{ shape: number[], data: number[][] }` - one row
 * per input - so a single string's vector is `data[0]`. Returns `null` rather
 * than throwing so the caller can raise one error that names the model.
 */
const vectorOf = (out: unknown): number[] | null => {
  if (typeof out !== "object" || out === null) return null;
  const data = (out as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const first: unknown = data[0];
  if (!Array.isArray(first)) return null;
  for (const n of first) {
    // A non-finite entry would poison every cosine score it touches, and a
    // NaN propagates through the ranking as a silently unsortable value.
    if (typeof n !== "number" || !Number.isFinite(n)) return null;
  }
  return first as number[];
};

export type WorkersAiEmbedderOptions = {
  /** Per-call deadline in milliseconds. */
  timeoutMs?: number;
};

/**
 * The production embedder: Workers AI through the `AI` binding.
 *
 * No API token anywhere in this path, which is why the repo needs no secret to
 * run. Throws `UpstreamFailedError` on a timeout, an unreadable response or a
 * wrong-length vector; the hybrid resolver in src/memory/semantic.ts catches
 * that and falls back to keyword recall, so an embedding outage degrades the
 * recall step instead of failing the triage.
 */
export const workersAiEmbedder = (
  ai: Ai,
  modelId: string = DEFAULT_EMBEDDING_MODEL_ID,
  options: WorkersAiEmbedderOptions = {}
): Embedder => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
  const run = ai.run.bind(ai) as unknown as EmbeddingRun;

  return {
    async embed(text) {
      const inference = run(modelId, {
        text: truncateForEmbedding(text),
        // Explicit on every call, never left to the model's default. See
        // EMBEDDING_POOLING: the failure this prevents is silent.
        pooling: EMBEDDING_POOLING
      });

      let timer: ReturnType<typeof setTimeout> | undefined;
      let out: unknown;
      try {
        out = await Promise.race([
          inference,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new UpstreamFailedError(
                    `Workers AI (${modelId}) did not return an embedding within ${timeoutMs}ms.`
                  )
                ),
              timeoutMs
            );
          })
        ]);
      } finally {
        // Without this a fast success still holds the request's IO context
        // open until the deadline elapses.
        if (timer !== undefined) clearTimeout(timer);
      }

      const vector = vectorOf(out);
      if (vector === null) {
        throw new UpstreamFailedError(
          `Workers AI (${modelId}) returned no embedding; got ${typeof out}.`
        );
      }
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new UpstreamFailedError(
          `Workers AI (${modelId}) returned ${vector.length} dimensions, ` +
            `but the index is fixed at ${EMBEDDING_DIMENSIONS}.`
        );
      }
      return vector;
    }
  };
};

// ---------------------------------------------------------------------------
// The offline embedder
// ---------------------------------------------------------------------------

/**
 * The axes `scriptedEmbedder` projects onto - one per dimension, so they are
 * exactly orthogonal and a cosine score between two texts is readable by hand.
 *
 * These are the subsystems an on-call engineer would name, not categories
 * chosen to make a test pass: the point of the double is that two reports
 * about the same subsystem score high even with no word in common, which is
 * the property real embeddings have and a keyword scan does not.
 */
export const SEMANTIC_AXES = [
  "database",
  "compute",
  "payments",
  "search",
  "auth",
  "network",
  "deploy",
  "storage"
] as const;

export type SemanticAxis = (typeof SEMANTIC_AXES)[number];

/**
 * Where the axes live in the vector. The band is wider than the axis list so
 * an axis can be added without moving the out-of-vocabulary buckets, which
 * would change every previously computed score.
 */
const AXIS_BAND = 32;

/**
 * How much an unknown word contributes, relative to 1.0 for a vocabulary hit.
 *
 * Out-of-vocabulary words are not dropped: each is hashed to its own bucket
 * above the axis band, so the same word in two texts pulls them together and
 * two different unknown words stay orthogonal. Without this, a report made
 * entirely of unknown words would embed as the zero vector and score 0 against
 * everything, which is a cliff a test could fall off without noticing. The
 * weight is well under 1 so that meaning dominates wording - the whole
 * distinction the acceptance criterion turns on.
 */
const OOV_WEIGHT = 0.35;

/**
 * The toy vocabulary: a word, and how its meaning splits across axes.
 *
 * A word on two axes is a word that is genuinely ambiguous in operations.
 * `pool` is the one that matters here - a connection pool and a worker thread
 * pool are unrelated incidents that share a word - and it is exactly the case
 * a keyword scan gets wrong and an embedding gets right.
 */
const VOCABULARY: Readonly<Record<string, Readonly<Partial<Record<SemanticAxis, number>>>>> = {
  // database
  postgres: { database: 1 },
  postgresql: { database: 1 },
  database: { database: 1 },
  replica: { database: 1 },
  primary: { database: 1 },
  deadlock: { database: 1 },
  deadlocked: { database: 1 },
  transaction: { database: 1 },
  vacuum: { database: 1 },
  "connection-pool": { database: 1 },
  connection: { database: 1 },
  connections: { database: 1 },
  writes: { database: 1 },
  write: { database: 1 },
  sessions: { database: 1 },
  session: { database: 0.5, auth: 0.5 },
  query: { database: 0.7, search: 0.3 },
  queries: { database: 0.7, search: 0.3 },

  // compute
  worker: { compute: 1 },
  workers: { compute: 1 },
  thread: { compute: 1 },
  threads: { compute: 1 },
  cpu: { compute: 1 },
  memory: { compute: 1 },
  resizer: { compute: 1 },
  isolate: { compute: 1 },
  queue: { compute: 1 },
  // Ambiguous on purpose: "connection pool" and "thread pool" are different
  // incidents that share this word.
  pool: { database: 0.5, compute: 0.5 },

  // payments
  checkout: { payments: 1 },
  payment: { payments: 1 },
  payments: { payments: 1 },
  stripe: { payments: 1 },
  charge: { payments: 1 },
  charged: { payments: 1 },
  card: { payments: 1 },
  billing: { payments: 1 },
  invoice: { payments: 1 },
  refund: { payments: 1 },

  // search
  search: { search: 1 },
  elasticsearch: { search: 1 },
  autocomplete: { search: 1 },
  indexing: { search: 0.7, storage: 0.3 },
  relevance: { search: 1 },

  // auth
  login: { auth: 1 },
  logins: { auth: 1 },
  oauth: { auth: 1 },
  token: { auth: 1 },
  tokens: { auth: 1 },
  signin: { auth: 1 },
  password: { auth: 1 },

  // network
  dns: { network: 1 },
  tls: { network: 1 },
  certificate: { network: 1 },
  "eu-west-1": { network: 0.5, deploy: 0.5 },
  gateway: { network: 1 },
  "502": { network: 1 },
  "504": { network: 1 },

  // deploy
  deploy: { deploy: 1 },
  deployed: { deploy: 1 },
  rollback: { deploy: 1 },
  release: { deploy: 1 },
  migration: { deploy: 0.5, database: 0.5 },
  canary: { deploy: 1 },

  // storage
  bucket: { storage: 1 },
  r2: { storage: 1 },
  upload: { storage: 1 },
  uploads: { storage: 1 },
  blob: { storage: 1 },
  // An image is a thing that is computed and a thing that is stored.
  image: { compute: 0.5, storage: 0.5 },
  images: { compute: 0.5, storage: 0.5 }
};

/**
 * Split text into cleaned words.
 *
 * The split is the same character class src/shared/keywords.ts uses for prose,
 * and each piece goes through the shared `cleanToken`, so "api.example.com"
 * and "eu-west-1" survive as single words here too. What is deliberately NOT
 * applied is the stop list, the plural stemming and the MAX_KEYWORDS cap: an
 * embedder reads the whole text, and a cap would make the vector depend on
 * where in the report a word appeared.
 */
const words = (text: string): string[] =>
  text
    .split(/[^\p{L}\p{N}.-]+/u)
    .map(cleanToken)
    .filter((t) => t !== "");

/**
 * Deterministic bucket for an unknown word, somewhere in the band above the
 * axes. FNV-1a because it needs to be stable across runs and processes - a
 * `Math.random()` or an insertion-order counter would make a score depend on
 * the order tests ran in.
 */
const oovDimension = (word: string, dimensions: number): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return AXIS_BAND + (hash % (dimensions - AXIS_BAND));
};

export type ScriptedEmbedder = Embedder & {
  /** Every text embedded, in order. Assert on what was sent through this. */
  readonly calls: readonly string[];
};

export type ScriptedEmbedderOptions = {
  /**
   * Vector length. Defaults to the real 768 so a test vector is accepted by
   * anything that checks the dimension count; a test that only cares about
   * ranking can shrink it to keep failure output readable.
   */
  dimensions?: number;
  /**
   * Return an embedding failure for these texts. This is how a test scripts an
   * embedding outage - the case the bound additive-recall convention says must
   * fall back to the keyword scan - without writing a throwing closure that
   * does not record its calls.
   */
  failWhen?: (text: string) => boolean;
};

/**
 * The offline embedder, and the reason the suite needs no Cloudflare account.
 *
 * Vocabulary words project onto their axes; unknown words get their own hashed
 * bucket at `OOV_WEIGHT`. The result is L2-normalised, so cosine similarity is
 * a plain dot product and a score is comparable to a score from any other
 * text this embedder produced.
 *
 * Normalising also pins the `Embedder` contract that production satisfies by
 * accident: real bge output is already unit length, so the fake and the real
 * thing put scores on the same scale and a threshold tuned against one is not
 * nonsense against the other.
 */
export const scriptedEmbedder = (options: ScriptedEmbedderOptions = {}): ScriptedEmbedder => {
  const dimensions = options.dimensions ?? EMBEDDING_DIMENSIONS;
  if (dimensions <= AXIS_BAND) {
    throw new RangeError(
      `scriptedEmbedder needs more than ${AXIS_BAND} dimensions: ` +
        `${AXIS_BAND} are reserved for the semantic axes.`
    );
  }
  const calls: string[] = [];

  return {
    get calls() {
      return calls;
    },
    async embed(text) {
      calls.push(text);
      if (options.failWhen?.(text) === true) {
        throw new UpstreamFailedError(
          `scriptedEmbedder was configured to fail for this text.`
        );
      }

      const vector = new Array<number>(dimensions).fill(0);
      for (const word of words(truncateForEmbedding(text))) {
        const meaning = VOCABULARY[word];
        if (meaning === undefined) {
          const d = oovDimension(word, dimensions);
          vector[d] = (vector[d] ?? 0) + OOV_WEIGHT;
          continue;
        }
        for (const [axis, weight] of Object.entries(meaning)) {
          if (weight === undefined) continue;
          const d = SEMANTIC_AXES.indexOf(axis as SemanticAxis);
          // Unreachable while VOCABULARY is typed by SemanticAxis, and worth a
          // line anyway: a negative index on a JS array sets a property rather
          // than an element, so a typo would vanish instead of failing.
          if (d < 0) continue;
          vector[d] = (vector[d] ?? 0) + weight;
        }
      }

      let sumSquares = 0;
      for (const v of vector) sumSquares += v * v;
      // Empty or whitespace-only text has no words at all. Returning the zero
      // vector is the honest answer - it scores 0 against everything, which is
      // what "no information" should do - and the resolver never asks for it,
      // because it short-circuits a blank report before embedding.
      if (sumSquares === 0) return vector;

      const norm = Math.sqrt(sumSquares);
      return vector.map((v) => v / norm);
    }
  };
};
