/**
 * TriageWorkflow, driven as a real Cloudflare Workflow.
 *
 * These are not unit tests of a function that happens to be called `run`. The
 * workflow engine runs inside the test worker, `introspectWorkflowInstance`
 * stubs individual steps, and the instance genuinely parks, genuinely resumes
 * on an event and genuinely errors - which is the only way to test the thing
 * that makes this unit worth writing as a Workflow at all.
 *
 * NOTHING HERE TOUCHES `env.AI`. The suite runs with `remoteBindings: false`,
 * so Workers AI has no implementation to call: a step that reached the model
 * would throw rather than pass. The two steps that make model calls
 * (`draft-hypothesis`, `draft-update`) are stubbed in every test, and the two
 * that are left to run for real (`collect-signals`, `publish`) make no network
 * call of any kind by construction - one reads a fixture compiled into the
 * script, the other reshapes values it was handed.
 *
 * HOW STEP ORDER IS PROVED. `waitForStepResult` can say that a step ran, but
 * not that it ran before another. So order is proved by removing a step: each
 * test in "step order" forces one step to fail and then asserts which steps
 * have results and which never ran at all. A step that cannot run until an
 * earlier one has finished is exactly a step that never runs when that earlier
 * one fails, and chaining the four cases pins the sequence.
 */
import { env, introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowInstanceIntrospector } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { WORKFLOW_STEPS } from "../src/shared/types.js";
import type { Severity } from "../src/shared/types.js";
import { SEEDED_SIGNAL_NOTE, collectSeededSignals, selectBundle } from "../src/workflow/seeded-signals.js";
import type { Diagnosis, PublishedUpdate } from "../src/workflow/triage-workflow.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const INCIDENT_ID = "inc_m4k2p1_9f3a";
const ROOM = "default";

const REPORT =
  "checkout is throwing 5xx for about one in ten customers in eu-west since the last deploy";

const DIAGNOSIS: Diagnosis = {
  title: "Checkout API 5xx spike in eu-west",
  severity: "sev1" satisfies Severity,
  hypothesis:
    "Deploy 4f1c9ab introduced a payment gateway timeout. The sample exception stream shows " +
    "PaymentGatewayTimeout starting four minutes after the rollout. Next: roll 4f1c9ab back in eu-west-1."
};

const DRAFT =
  "Some customers are seeing errors when completing a purchase. Our team is engaged and " +
  "working on it now. We will post another update within 30 minutes.";

/**
 * `AgentWorkflow` refuses to start without these three internal fields -
 * `agent.runWorkflow()` normally injects them, and they are what `this.agent`
 * is resolved from. A test that drives the Workflow binding directly has to
 * supply them, so they are spelled out here rather than hidden in a helper
 * that would make the dependency invisible.
 *
 * The binding name is the Durable Object binding, which equals the class name
 * by bound decision; the workflow name is the Workflow binding.
 */
const paramsFor = (report: string = REPORT) =>
  ({
    incidentId: INCIDENT_ID,
    report,
    room: ROOM,
    __agentName: ROOM,
    __agentBinding: "IncidentAgent",
    __workflowName: "TRIAGE_WORKFLOW"
  }) as unknown as NonNullable<Parameters<typeof env.TRIAGE_WORKFLOW.create>[0]>["params"];

/**
 * A real Workflow instance starting, parking, resuming and reaching a terminal
 * status does not fit vitest's 5-second default, and the `stepRan` probes below
 * each spend a fixed budget deciding a step never ran.
 */
const TEST_TIMEOUT = 30_000;

/** Unique per test, because a Workflow instance id is permanent within a worker. */
let seq = 0;
const nextId = (label: string): string => `test-${label}-${++seq}`;

/**
 * The steps that cannot run in this environment, stubbed.
 *
 * `recall-similar` is stubbed because it is the one step that calls the agent
 * over RPC, and `draft-hypothesis` / `draft-update` because they are the only
 * two that reach the model. `collect-signals` and `publish` are deliberately
 * left to run for real: between them they are the proof that a value computed
 * in the first step survives the approval gate and arrives in the last one.
 */
const STUBBED: Record<string, unknown> = {
  "recall-similar": [],
  "draft-hypothesis": DIAGNOSIS,
  "draft-update": DRAFT
};

const stubSteps = async (
  instance: WorkflowInstanceIntrospector,
  options: { except?: string[] } = {}
) => {
  const except = options.except ?? [];
  await instance.modify(async (m) => {
    // Retries are configured in seconds; without this the order tests below
    // would really sit through an exponential backoff to reach a failure they
    // already know is permanent.
    await m.disableRetryDelays();
    for (const [name, result] of Object.entries(STUBBED)) {
      // The introspector refuses to mock an error on a step whose result is
      // already mocked, so a step a test wants to fail must be left unstubbed.
      if (!except.includes(name)) await m.mockStepResult({ name }, result);
    }
  });
};

/**
 * Did this step ever run?
 *
 * Only safe once the instance has reached a terminal status: by then every
 * step that was going to run has run, so a `waitForStepResult` that has not
 * settled is a step the engine never reached. A failed step counts as having
 * run - it rejects rather than hanging - which is what makes this usable on
 * the step that was forced to fail.
 */
const NEVER_RAN = Symbol("never-ran");
const stepRan = async (
  instance: WorkflowInstanceIntrospector,
  name: string
): Promise<boolean> => {
  const settled = instance
    .waitForStepResult({ name })
    .then(() => true as const)
    .catch(() => true as const);
  const gaveUp = new Promise<typeof NEVER_RAN>((resolve) =>
    setTimeout(() => resolve(NEVER_RAN), 200)
  );
  return (await Promise.race([settled, gaveUp])) === true;
};

/**
 * Assert the instance is parked at the human gate.
 *
 * Deliberately NOT `waitForStatus("waiting")`. The local Workflows engine in
 * the test plugin never sets that status: an instance suspended in
 * `step.waitForEvent` stays `running`, and `waitForStatus("waiting")` therefore
 * hangs until the test times out. What is observable - and what actually
 * matters - is the pair of facts either side of the gate: `draft-update` has a
 * result, and `publish` does not and will not get one until an event arrives.
 *
 * That the instance is genuinely suspended on an event, rather than merely slow,
 * is proved separately by the `forceEventTimeout` test below: an instance that
 * was not waiting for an event could not be failed by withholding one.
 */
const expectParkedAtApproval = async (
  instance: WorkflowInstanceIntrospector
): Promise<void> => {
  await instance.waitForStepResult({ name: "draft-update" });
  expect(await stepRan(instance, "publish"), "publish ran before approval").toBe(false);
};

/** Deliver the human's decision to the parked instance. */
const decide = (
  instance: WorkflowInstanceIntrospector,
  payload: { approved: boolean; reason?: string }
): Promise<unknown> =>
  instance.modify(async (m) => {
    await m.mockEvent({ type: "approval", payload });
  });

// ---------------------------------------------------------------------------

/**
 * Introspect an id, hand it to the test, and dispose afterwards.
 *
 * Disposal is not optional housekeeping: the introspector installs step mocks
 * on the Workflow, and a mock left behind leaks into the next test in the same
 * worker. Done with try/finally rather than `await using` so the file does not
 * depend on `Symbol.asyncDispose` being in the configured lib.
 */
const drive = async (
  label: string,
  body: (ctx: { id: string; instance: WorkflowInstanceIntrospector }) => Promise<void>
): Promise<void> => {
  const id = nextId(label);
  const instance = await introspectWorkflowInstance(env.TRIAGE_WORKFLOW, id);
  try {
    await body({ id, instance });
  } finally {
    await instance.dispose();
  }
};

describe("TriageWorkflow: the approval gate", () => {
  it("parks at await-approval, and an approve event carries the draft through publish", () =>
    drive("approve", async ({ id, instance }) => {
      await stubSteps(instance);

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });

      // The whole reason this unit is a Workflow: the instance stops with the
      // first four steps done and stays stopped, holding a half-finished piece
      // of work across a wait no request could survive.
      for (const step of ["collect-signals", "recall-similar", "draft-hypothesis", "draft-update"]) {
        expect(await stepRan(instance, step), `${step} should have run before the gate`).toBe(true);
      }
      await expectParkedAtApproval(instance);

      await decide(instance, { approved: true, reason: "checked the rollback plan" });

      await instance.waitForStatus("complete");
      const published = (await instance.getOutput()) as PublishedUpdate;

      // The approved text is published verbatim. If `publish` re-derived the
      // update instead of replaying the cached draft, this is the assertion that
      // would catch it.
      expect(published.update).toBe(DRAFT);
      expect(published.incidentId).toBe(INCIDENT_ID);
      expect(published.title).toBe(DIAGNOSIS.title);
      expect(published.severity).toBe(DIAGNOSIS.severity);
      expect(published.hypothesis).toBe(DIAGNOSIS.hypothesis);
      expect(published.publishedAt).toBeGreaterThan(0);

      // `collect-signals` ran for real and `publish` ran for real, with the human
      // gate between them. `signalBundleId` is the proof a value *computed* in
      // step one survived the park and arrived in step six: unlike
      // `signalProvenance`, which is a constant and so would survive being
      // hardcoded in `publish`, the bundle id depends on the report.
      expect(published.signalProvenance).toBe("seeded-fixture");
      expect(published.signalBundleId).toBe("checkout-5xx");
      expect(published.signalBundleId).toBe(collectSeededSignals(REPORT, 0).bundleId);
    }),
    TEST_TIMEOUT
  );

  it("carries the bundle a different report selects all the way to publish", () =>
    drive("flow", async ({ id, instance }) => {
      await stubSteps(instance);

      // The same run against a report that picks the auth bundle instead. Two
      // runs disagreeing on this field is what rules out `publish` inventing
      // it: a constant cannot be right in both.
      await env.TRIAGE_WORKFLOW.create({
        id,
        params: paramsFor("nobody can log in, every sign in returns a 401 since the cert rotation")
      });
      await expectParkedAtApproval(instance);
      await decide(instance, { approved: true });
      await instance.waitForStatus("complete");

      const published = (await instance.getOutput()) as PublishedUpdate;
      expect(published.signalBundleId).toBe("auth-failures");
    }),
    TEST_TIMEOUT
  );

  it("surfaces a reject as a WorkflowRejectedError naming the reason", () =>
    drive("reject", async ({ id, instance }) => {
      await stubSteps(instance);

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });
      await expectParkedAtApproval(instance);

      await decide(instance, { approved: false, reason: "names the vendor, rewrite it" });

      // A rejection must reach the runtime as a failure. The agent has already
      // recorded `rejected` from the decision itself and its error callback does
      // not overwrite a terminal status, so a rejected incident stays rejected
      // rather than being relabelled failed - but the instance must still stop.
      await instance.waitForStatus("errored");
      const error = await instance.getError();
      expect(error.message).toContain("names the vendor, rewrite it");
      expect(error.message.toLowerCase()).toContain("rejected");

      // And it stops at the gate: nothing is published after a rejection.
      expect(await stepRan(instance, "publish"), "a rejected draft must never publish").toBe(false);
    }),
    TEST_TIMEOUT
  );

  it("fails rather than publishing when the approval never arrives", () =>
    drive("timeout", async ({ id, instance }) => {
      await stubSteps(instance);
      await instance.modify(async (m) => {
        await m.forceEventTimeout({ name: "await-approval" });
      });

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });

      await instance.waitForStatus("errored");
      expect(await stepRan(instance, "publish"), "a stale draft must never publish").toBe(false);
    }),
    TEST_TIMEOUT
  );
});

describe("TriageWorkflow: step order", () => {
  it("runs exactly the six bound step names, and nothing else of its own", () =>
    drive("names", async ({ id, instance }) => {
      await stubSteps(instance);

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });
      await expectParkedAtApproval(instance);
      await decide(instance, { approved: true });
      await instance.waitForStatus("complete");

      // Step names are durable identity: a rename changes which cached result a
      // retry picks up, so the set is asserted against the bound enum rather
      // than against a list copied into this file.
      //
      // `await-approval` is excluded from this loop because it is the one step
      // that is a `waitForEvent` and not a `step.do`, so it never produces a
      // step result for `waitForStepResult` to return. Its name is pinned
      // instead by the `forceEventTimeout({ name: "await-approval" })` test
      // above, which only has an effect if the engine finds a wait step under
      // exactly that name - and by the resumption here, since the SDK would
      // otherwise have parked this instance under its own default,
      // "wait-for-approval".
      for (const step of WORKFLOW_STEPS.filter((name) => name !== "await-approval")) {
        expect(await stepRan(instance, step), `bound step ${step} did not run`).toBe(true);
      }
      expect(await instance.getOutput()).toBeDefined();

      // The bound order, spelled out once, so a reordering of the enum fails here
      // rather than silently changing what the order tests below mean.
      expect([...WORKFLOW_STEPS]).toEqual([
        "collect-signals",
        "recall-similar",
        "draft-hypothesis",
        "draft-update",
        "await-approval",
        "publish"
      ]);
    }),
    TEST_TIMEOUT
  );

  it("collect-signals gates everything: when it fails, no later step runs", () =>
    drive("order-1", async ({ id, instance }) => {
      await stubSteps(instance, { except: ["collect-signals"] });
      await instance.modify(async (m) => {
        await m.mockStepError({ name: "collect-signals" }, new Error("fixture unavailable"));
      });

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });
      await instance.waitForStatus("errored");

      for (const step of ["recall-similar", "draft-hypothesis", "draft-update", "publish"]) {
        expect(await stepRan(instance, step), `${step} ran despite collect-signals failing`).toBe(
          false
        );
      }
    }),
    TEST_TIMEOUT
  );

  it("draft-hypothesis precedes draft-update and publish, and follows collect-signals", () =>
    drive("order-3", async ({ id, instance }) => {
      await stubSteps(instance, { except: ["draft-hypothesis"] });
      await instance.modify(async (m) => {
        await m.mockStepError({ name: "draft-hypothesis" }, new Error("model refused"));
      });

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });
      await instance.waitForStatus("errored");

      expect(await stepRan(instance, "collect-signals")).toBe(true);
      expect(await stepRan(instance, "recall-similar")).toBe(true);
      expect(await stepRan(instance, "draft-update")).toBe(false);
      expect(await stepRan(instance, "publish")).toBe(false);
    }),
    TEST_TIMEOUT
  );

  it("draft-update precedes publish, and follows draft-hypothesis", () =>
    drive("order-4", async ({ id, instance }) => {
      await stubSteps(instance, { except: ["draft-update"] });
      await instance.modify(async (m) => {
        await m.mockStepError({ name: "draft-update" }, new Error("model refused"));
      });

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });
      await instance.waitForStatus("errored");

      expect(await stepRan(instance, "draft-hypothesis")).toBe(true);
      expect(await stepRan(instance, "publish")).toBe(false);
    }),
    TEST_TIMEOUT
  );
});

describe("TriageWorkflow: degradation", () => {
  it("triages on without recall when the recall step cannot be served", () =>
    drive("no-recall", async ({ id, instance }) => {
      // recall-similar is left unstubbed so it can be forced to fail outright:
      // this is the agent RPC being unavailable for the whole retry budget.
      await stubSteps(instance, { except: ["recall-similar"] });
      await instance.modify(async (m) => {
        await m.mockStepError({ name: "recall-similar" }, new Error("agent unreachable"));
      });

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor() });

      // Recall is enrichment, not a precondition. The step fails, the triage
      // continues, and the incident still reaches a human for approval.
      expect(await stepRan(instance, "draft-hypothesis")).toBe(true);
      await expectParkedAtApproval(instance);

      await decide(instance, { approved: true });
      await instance.waitForStatus("complete");
      expect(((await instance.getOutput()) as PublishedUpdate).update).toBe(DRAFT);
    }),
    TEST_TIMEOUT
  );

  it("refuses an empty report without burning the retry budget", () =>
    drive("empty", async ({ id, instance }) => {
      await stubSteps(instance);

      await env.TRIAGE_WORKFLOW.create({ id, params: paramsFor("   \n  ") });
      await instance.waitForStatus("errored");

      // `getError()` reports the instance-level message, not the step's own, so
      // what is assertable here is that the step refused *without* retrying -
      // which is the whole point of NonRetryableError.
      const error = await instance.getError();
      expect(error.message).toContain("NonRetryableError");
      expect(await stepRan(instance, "recall-similar")).toBe(false);
    }),
    TEST_TIMEOUT
  );
});

describe("the seeded signal fixture", () => {
  it("is sample data, and says so in the value the step returns", () => {
    const collected = collectSeededSignals(REPORT, 1_700_000_000_000);

    expect(collected.provenance).toBe("seeded-fixture");
    expect(collected.note).toBe(SEEDED_SIGNAL_NOTE);
    expect(collected.note).toContain("SEEDED SAMPLE DATA");
    // Every source is prefixed, so the words reach the prompt and the timeline
    // and not only this file.
    for (const signal of collected.signals) {
      expect(signal.source.startsWith("sample:")).toBe(true);
    }
  });

  it("picks the bundle the report points at, newest signal first", () => {
    const now = 1_700_000_000_000;
    const collected = collectSeededSignals(REPORT, now);

    expect(collected.bundleId).toBe("checkout-5xx");
    expect(collected.signals.length).toBeGreaterThan(1);
    const times = collected.signals.map((s) => s.observedAt);
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(Math.max(...times)).toBeLessThanOrEqual(now);
  });

  it("falls back to a thin bundle rather than inventing evidence", () => {
    const collected = collectSeededSignals("something nobody has a dashboard for", 1_700_000_000_000);

    expect(collected.bundleId).toBe("no-match");
    expect(collected.signals).toHaveLength(1);
    expect(collected.provenance).toBe("seeded-fixture");
  });

  it("is deterministic for a given clock, which is what makes the step cacheable", () => {
    const a = collectSeededSignals(REPORT, 42_000);
    const b = collectSeededSignals(REPORT, 42_000);
    expect(a).toEqual(b);
  });
});

describe("seeded signals: the bundle the report matches best", () => {
  // The case that exposed this. Live, this report hit `checkout-5xx` on the
  // single word "payment" because that bundle is declared first, and the
  // triage then blamed a checkout deploy for a queue backlog. Every bundle
  // matched something, so nothing was empty and no test failed.
  it("picks queue-backlog for a consumer-lag report, not checkout on the word payment", () => {
    expect(
      selectBundle(
        "Payments webhook consumer is lagging 40 minutes behind and the retry queue is growing in us-east-1"
      ).id
    ).toBe("queue-backlog");
  });

  it("still picks checkout-5xx for an actual checkout report", () => {
    expect(
      selectBundle("Checkout is throwing 502s and 5xx rate is climbing after the deploy").id
    ).toBe("checkout-5xx");
  });

  it("weighs matches rather than taking the first bundle declared", () => {
    // "connection pool" is three database needles against checkout's one.
    expect(
      selectBundle("payment service connection pool is exhausted, postgres query queue deep").id
    ).not.toBe("checkout-5xx");
  });

  it("falls back, and says so, when nothing matches", () => {
    expect(selectBundle("the office wifi is flaky today").id).toBe("no-match");
  });

  it("is case-insensitive", () => {
    expect(selectBundle("CHECKOUT 5XX SPIKE").id).toBe("checkout-5xx");
  });
});
