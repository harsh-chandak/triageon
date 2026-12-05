/**
 * The memory loop, end to end.
 *
 * Every other suite tests one module. This one tests the claim the whole design
 * rests on: that a published incident becomes something the NEXT triage finds,
 * so recall changes the next answer instead of decorating it.
 *
 * It is here, outside any one module's suite, because no module can prove it
 * alone. The store can show that `recallSimilar` matches rows; the agent can
 * show that it relays a completion. Only together do they show that completing
 * a triage writes a row that a later report retrieves - which is exactly the
 * seam where this was broken: recall was wired up and nothing ever wrote a
 * memory, so `recall-similar` ran on every triage and always found nothing.
 * That failure is invisible from inside either module.
 *
 * The two protected seams are replaced on the live instance rather than by
 * subclassing, because a subclass of IncidentAgent would need its own Durable
 * Object binding in wrangler.jsonc.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../src/llm/index.js";
import type { IncidentMemory } from "../src/shared/types.js";

type Seamed = {
  model: () => unknown;
  startTriage: (params: unknown) => Promise<string>;
  openIncidentFromText: (text: string) => Promise<{ incidentId: string }>;
  recallSimilarForTriage: (
    incidentId: string,
    report: string,
    limit: number
  ) => Promise<IncidentMemory[]>;
  onWorkflowComplete: (name: string, id: string, result?: unknown) => Promise<void>;
  onWorkflowError: (name: string, id: string, error: string) => Promise<void>;
  getIncidentView: (id: string) => Promise<unknown>;
};

/** A classifier that always answers, so the test is about memory and not the model. */
const classifier = (title: string, severity: string) =>
  scriptedModel([() => JSON.stringify({ title, severity })]);

const room = (name: string) => env.IncidentAgent.get(env.IncidentAgent.idFromName(name));

const FIRST =
  "Checkout is throwing 502s and the connection pool looks saturated after the 14:10 deploy";
const LATER =
  "Checkout 502s again, connection pool saturated, started around 09:30";

describe("the memory loop", () => {
  it("recalls a published incident when a similar one is reported later", async () => {
    const recalled = await runInDurableObject(room("loop-recall"), async (instance) => {
      const agent = instance as unknown as Seamed;
      const workflowIds = ["wf-first", "wf-later"];
      let started = 0;

      agent.model = () => classifier("Checkout 502s, pool saturated", "sev2");
      agent.startTriage = async () => workflowIds[started++]!;

      const first = await agent.openIncidentFromText(FIRST);

      // Nothing is remembered yet: the triage has not published.
      const beforePublish = await agent.recallSimilarForTriage("inc_probe_0000", LATER, 5);
      expect(beforePublish).toEqual([]);

      // The workflow publishes. This is the callback that must write the memory.
      await agent.onWorkflowComplete("TRIAGE_WORKFLOW", "wf-first", {
        incidentId: first.incidentId,
        update: "Raised the connection pool ceiling and drained the stuck clients.",
        status: "published"
      });

      // A second, similar outage. The first is terminal, so this opens a new one.
      const later = await agent.openIncidentFromText(LATER);
      expect(later.incidentId).not.toBe(first.incidentId);

      return {
        firstId: first.incidentId,
        laterId: later.incidentId,
        hits: await agent.recallSimilarForTriage(later.incidentId, LATER, 5)
      };
    });

    // The point of the whole exercise.
    expect(recalled.hits.map((m) => m.incidentId)).toContain(recalled.firstId);

    const hit = recalled.hits.find((m) => m.incidentId === recalled.firstId)!;
    expect(hit.resolution).toBe(
      "Raised the connection pool ceiling and drained the stuck clients."
    );
    expect(hit.severity).toBe("sev2");
    // Stored in the one bound format, so the match side can tokenize it back.
    expect(hit.keywords).toBe(hit.keywords.toLowerCase().trim());
    expect(hit.keywords).not.toBe("");

    // It never recalls itself.
    expect(recalled.hits.map((m) => m.incidentId)).not.toContain(recalled.laterId);
  });

  it("remembers nothing when the human rejected the update", async () => {
    const hits = await runInDurableObject(room("loop-rejected"), async (instance) => {
      const agent = instance as unknown as Seamed;
      agent.model = () => classifier("Checkout 502s, pool saturated", "sev2");
      agent.startTriage = async () => "wf-rejected";

      await agent.openIncidentFromText(FIRST);
      // rejectWorkflow() throws inside the workflow, so a rejection arrives here.
      await agent.onWorkflowError("TRIAGE_WORKFLOW", "wf-rejected", "Rejected: wrong service.");

      return agent.recallSimilarForTriage("inc_probe_0000", LATER, 5);
    });

    // An unreviewed hypothesis must not be handed to the next incident as
    // though a human had signed it off.
    expect(hits).toEqual([]);
  });

  it("does not remember an incident whose triage failed", async () => {
    const hits = await runInDurableObject(room("loop-failed"), async (instance) => {
      const agent = instance as unknown as Seamed;
      agent.model = () => classifier("Checkout 502s, pool saturated", "sev2");
      agent.startTriage = async () => "wf-failed";

      await agent.openIncidentFromText(FIRST);
      await agent.onWorkflowComplete("TRIAGE_WORKFLOW", "wf-failed", {
        update: "half a draft",
        status: "failed"
      });

      return agent.recallSimilarForTriage("inc_probe_0000", LATER, 5);
    });
    expect(hits).toEqual([]);
  });
});
