/**
 * SEEDED SAMPLE DATA. THIS IS NOT AN OBSERVABILITY INTEGRATION.
 *
 * The `collect-signals` step of the triage workflow is deliberately out of
 * scope as a real integration: it reads the static bundles below instead of
 * querying Datadog, Sentry, Grafana or anything else. Nothing in this file
 * makes a network call, and nothing in this file can.
 *
 * Why a TypeScript module rather than a JSON or YAML fixture:
 *
 *   - A Worker has no filesystem at runtime. A data file would be bundled into
 *     the script anyway, so "a fixture on disk" is an illusion that only costs
 *     a loader.
 *   - As TypeScript, every `severityHint` below is checked against the bound
 *     `Severity` union at build time. A fixture in JSON would be free to drift
 *     to "critical" or "P1" and only fail in front of a reviewer.
 *
 * Why it is hard to mistake for a live source: every `source` carries a
 * literal `sample:` prefix, and every collection carries
 * `provenance: "seeded-fixture"` - a single-member literal type, so any
 * consumer that tries to branch on a live source fails to typecheck - plus
 * {@link SEEDED_SIGNAL_NOTE}, which the workflow puts into the incident
 * timeline so the words appear in the UI and not only in this file.
 *
 * Shape and location are the bound convention "seeded signal fixture shape".
 */
import type { Severity } from "../shared/types.js";

/**
 * Carried on every collection and written into the incident timeline by the
 * `collect-signals` step, so a reader of the running app - not just a reader
 * of this file - is told the signals are sample data.
 */
export const SEEDED_SIGNAL_NOTE =
  "SEEDED SAMPLE DATA: triageon ships a static signal fixture. " +
  "collect-signals reads it in-process and queries no observability vendor.";

/** One sample signal, as an on-call dashboard row would read. */
export type SeededSignal = {
  /**
   * Fictional source. The `sample:` prefix is part of the type, so a real
   * vendor name cannot be assigned here without changing the type.
   */
  source: `sample:${string}`;
  /** One line: what the signal says. */
  summary: string;
  /** The level this signal alone would argue for. Advisory, never authoritative. */
  severityHint: Severity;
  /** Epoch milliseconds, per the bound timestamp convention. */
  observedAt: number;
};

/** A fixture entry. `observedAt` is derived at collection time from `ageMinutes`. */
type SeededSignalTemplate = Omit<SeededSignal, "observedAt"> & {
  /** How long before collection this signal fired. */
  ageMinutes: number;
};

/** A named group of sample signals, selected by matching the report text. */
export type SeededSignalBundle = {
  /** Reported in the progress detail so the UI shows which bundle was used. */
  id: string;
  /**
   * Lowercase substrings. A report selects this bundle if it contains any of
   * them. Substrings rather than tokens so "5xx" matches "5xx-rate" and
   * "latency" matches "latencies" without a stemmer.
   */
  match: readonly string[];
  signals: readonly SeededSignalTemplate[];
};

/**
 * The bundles, most specific first. Order is load-bearing: the first bundle
 * with a hit wins, so a report mentioning both "database" and "latency" gets
 * the database bundle, which is the more actionable of the two.
 */
export const SEEDED_SIGNAL_BUNDLES: readonly SeededSignalBundle[] = [
  {
    id: "checkout-5xx",
    match: ["checkout", "5xx", "500", "payment", "order"],
    signals: [
      {
        source: "sample:error-rate",
        summary:
          "checkout-api 5xx rate 11.4% over 5m (baseline 0.2%), concentrated in eu-west-1",
        severityHint: "sev1",
        ageMinutes: 4
      },
      {
        source: "sample:exceptions",
        summary:
          "812 new events of PaymentGatewayTimeout in 6m, first seen 00:04 after deploy 4f1c9ab",
        severityHint: "sev1",
        ageMinutes: 6
      },
      {
        source: "sample:deploys",
        summary: "checkout-api 4f1c9ab rolled to 100% of eu-west-1 nine minutes ago",
        severityHint: "sev2",
        ageMinutes: 9
      }
    ]
  },
  {
    id: "database-saturation",
    match: ["database", "db", "postgres", "connection", "pool", "query", "deadlock"],
    signals: [
      {
        source: "sample:db-metrics",
        summary: "primary connection pool at 98/100 for 8m; 37 queries queued",
        severityHint: "sev2",
        ageMinutes: 3
      },
      {
        source: "sample:slow-queries",
        summary:
          "p99 on orders_by_account 2.9s, up from 40ms; sequential scan after an index was dropped",
        severityHint: "sev2",
        ageMinutes: 7
      },
      {
        source: "sample:replication",
        summary: "replica lag 42s and climbing on replica-2",
        severityHint: "sev3",
        ageMinutes: 11
      }
    ]
  },
  {
    id: "latency-regression",
    match: ["latency", "slow", "timeout", "p99", "p95", "degraded"],
    signals: [
      {
        source: "sample:latency",
        summary: "edge p95 1.8s against a 400ms objective, worldwide",
        severityHint: "sev2",
        ageMinutes: 5
      },
      {
        source: "sample:saturation",
        summary: "api-gateway CPU 91% on 6 of 8 instances; no autoscale event fired",
        severityHint: "sev2",
        ageMinutes: 8
      }
    ]
  },
  {
    // Added after a live run: an asynchronous backlog is one of the commonest
    // on-call reports and the fixture had no shape for it, so those reports
    // landed on whichever bundle shared a word with them.
    id: "queue-backlog",
    match: [
      "queue",
      "consumer",
      "lag",
      "backlog",
      "webhook",
      "kafka",
      "sqs",
      "pubsub",
      "retry",
      "offset",
      "partition",
      "behind"
    ],
    signals: [
      {
        source: "sample:queue-depth",
        summary:
          "payments-webhook consumer group lag 41m and rising, 182k messages behind on us-east-1",
        severityHint: "sev2",
        ageMinutes: 3
      },
      {
        source: "sample:consumer-health",
        summary:
          "2 of 6 payments-webhook consumers heartbeating; 4 left the group after repeated rebalances",
        severityHint: "sev1",
        ageMinutes: 7
      },
      {
        source: "sample:retries",
        summary:
          "retry queue depth up 9x in 20m, oldest message 43m old and approaching the 60m TTL",
        severityHint: "sev2",
        ageMinutes: 5
      }
    ]
  },
  {
    id: "auth-failures",
    match: ["login", "auth", "sign in", "signin", "token", "session", "oauth"],
    signals: [
      {
        source: "sample:auth-metrics",
        summary: "login success rate 61% (baseline 99.3%); failures are 401, not 5xx",
        severityHint: "sev1",
        ageMinutes: 2
      },
      {
        source: "sample:certificates",
        summary: "idp-signing certificate rotated 14 minutes ago; one verifier still pins the old key",
        severityHint: "sev2",
        ageMinutes: 14
      }
    ]
  }
];

/**
 * Used when the report matches no bundle. It is deliberately thin and says so:
 * an empty-handed triage must read as empty-handed, because the hypothesis
 * prompt is instructed to refuse to invent a cause when the evidence does not
 * point anywhere. Returning a plausible-looking bundle here would manufacture
 * exactly the false confidence the prompt is written to avoid.
 */
export const SEEDED_FALLBACK_BUNDLE: SeededSignalBundle = {
  id: "no-match",
  match: [],
  signals: [
    {
      source: "sample:health",
      summary:
        "no sample bundle matches this report; the only signal is that overall error rate is nominal",
      severityHint: "sev3",
      ageMinutes: 1
    }
  ]
};

/** What the `collect-signals` step returns and caches. */
export type CollectedSignals = {
  /**
   * A one-member literal type, on purpose. There is no live signal source in
   * this build, so there is no second value to branch on, and adding one is a
   * type change a reviewer sees rather than a config flag they do not.
   */
  provenance: "seeded-fixture";
  /** Which bundle matched, or "no-match". */
  bundleId: string;
  /** {@link SEEDED_SIGNAL_NOTE}, carried so it reaches the timeline and the UI. */
  note: string;
  /** Newest first. */
  signals: SeededSignal[];
};

/**
 * The bundle the report matches BEST, or the fallback. Pure, case-insensitive.
 *
 * Scored rather than first-hit. First-hit looked equivalent and was not: a
 * report reading "payments webhook consumer is lagging, retry queue growing"
 * hit `checkout-5xx` on the single word "payment" because that bundle is
 * declared first, and the triage then confidently blamed a checkout deploy for
 * a queue backlog. Seen in a live run, not in a test - every bundle matched
 * something, so nothing was empty and nothing failed.
 *
 * Counting distinct needles makes the obviously-right bundle win on weight
 * instead of on declaration order, and leaves a genuinely unmatched report to
 * the fallback, which says plainly that nothing matched.
 */
export const selectBundle = (report: string): SeededSignalBundle => {
  const haystack = report.toLowerCase();
  let best: SeededSignalBundle | undefined;
  let bestScore = 0;

  for (const bundle of SEEDED_SIGNAL_BUNDLES) {
    const score = bundle.match.filter((needle) => haystack.includes(needle)).length;
    // Strictly greater, so a tie keeps declaration order.
    if (score > bestScore) {
      best = bundle;
      bestScore = score;
    }
  }
  return best ?? SEEDED_FALLBACK_BUNDLE;
};

/**
 * Resolve the fixture for one report.
 *
 * `now` is a parameter rather than a `Date.now()` call so the function is pure
 * and the test can assert exact timestamps. The caller passes the clock reading
 * it took inside the durable step, which is what freezes these timestamps for
 * the life of the workflow instance: a retry after an eviction replays the
 * cached step result, so the signals never appear to have moved.
 */
export const collectSeededSignals = (report: string, now: number): CollectedSignals => {
  const bundle = selectBundle(report);
  return {
    provenance: "seeded-fixture",
    bundleId: bundle.id,
    note: SEEDED_SIGNAL_NOTE,
    signals: bundle.signals
      .map(({ ageMinutes, ...signal }) => ({
        ...signal,
        observedAt: now - ageMinutes * 60_000
      }))
      .sort((a, b) => b.observedAt - a.observedAt)
  };
};

/**
 * Format a collection for the hypothesis and status-update prompts.
 *
 * `HypothesisInput.signals` is a list of ready-made lines rather than a
 * structured type, deliberately: the llm unit refused to bind this fixture's
 * shape into its prompts, so the flattening belongs here, in the unit that
 * owns the shape. Every line keeps its `sample:` source, so the model is also
 * told the evidence is sample data.
 */
export const signalLines = (collected: CollectedSignals): string[] =>
  collected.signals.map((s) => `${s.source} [${s.severityHint}] ${s.summary}`);
