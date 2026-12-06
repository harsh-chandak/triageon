/**
 * The agent unit: IncidentAgent.
 *
 * Nothing here touches `env.AI`. The agent's one inference - the classification
 * at open - goes through its `model()` seam, and every test replaces that seam
 * with `scriptedModel()`. The second seam, `startTriage()`, is replaced the
 * same way so the relaying tests can drive the workflow callbacks by hand
 * instead of waiting on a real Workflow instance.
 *
 * Both seams are replaced on the live instance through `runInDurableObject`
 * rather than by subclassing, because a subclass of IncidentAgent would need
 * its own Durable Object binding in wrangler.jsonc, which this unit does not
 * own.
 *
 * Every test uses its own Durable Object instance name, so no test inherits
 * another's database.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { IncidentAgent } from "../src/agent/incident-agent.js";
import { scriptedModel } from "../src/llm/index.js";
import { rememberIncident } from "../src/memory/store.js";
import type { ScriptedModel, ScriptedReply } from "../src/llm/index.js";
import type { Connection } from "agents";
import type {
  IncidentView,
  ProgressStatus,
  ServerMessage,
  Severity,
  WorkflowStepName
} from "../src/shared/types.js";

/**
 * The bound id format, written out here rather than imported from the unit
 * under test: a test that shared the producer's regex could not catch the
 * producer changing format.
 */
const INCIDENT_ID = /^inc_[0-9a-z]+_[0-9a-f]{4}$/;

const REPORT = "Checkout 5xx rate jumped to 40% after the 14:10 deploy";

/** What the scripted model answers a classification prompt with. */
const classification = (title: string, severity: Severity): string =>
  JSON.stringify({ title, severity });

type Resume = { approved: boolean; workflowId: string; reason?: string };

type Harness = {
  stub: DurableObjectStub<IncidentAgent>;
  /** Every frame the agent broadcast to the room, in order. */
  frames: ServerMessage[];
  /** Every approveWorkflow / rejectWorkflow the agent asked for. */
  resumes: Resume[];
  model: ScriptedModel;
  /** Run something against the live instance. */
  inside: <R>(fn: (agent: IncidentAgent) => R | Promise<R>) => Promise<R>;
};

/**
 * A fresh room with both seams replaced and the broadcast channel captured.
 *
 * `workflowId: null` makes startTriage throw, which is how the "the workflow
 * will not start" path is exercised.
 */
const room = async (
  name: string,
  options: {
    replies?: ScriptedReply[];
    workflowId?: string | null;
    /** Leave broadcasting real, for the test that reads it off a socket. */
    captureBroadcasts?: boolean;
  } = {}
): Promise<Harness> => {
  const stub = env.IncidentAgent.get(
    env.IncidentAgent.idFromName(name)
  ) as DurableObjectStub<IncidentAgent>;

  // An RPC call first, so the framework runs onStart() and the incident tables
  // exist before anything reaches into the instance. getIncidentView is the
  // only one of the three that neither writes nor calls out.
  await stub.getIncidentView("warm-up");

  const frames: ServerMessage[] = [];
  const resumes: Resume[] = [];
  const model = scriptedModel(
    options.replies ?? [classification("Checkout 5xx spike", "sev1")]
  );
  const workflowId = options.workflowId === undefined ? "wf-test" : options.workflowId;

  await runInDurableObject(stub, (agent: IncidentAgent) => {
    const seams = agent as unknown as Record<string, unknown>;
    seams.model = () => model;
    seams.startTriage = async () => {
      if (workflowId === null) throw new Error("no Workflow in this test");
      return workflowId;
    };
    if (options.captureBroadcasts !== false) {
      seams.broadcast = (message: string) => {
        frames.push(JSON.parse(message) as ServerMessage);
      };
    }
    seams.approveWorkflow = async (id: string, data?: { reason?: string }) => {
      resumes.push({ approved: true, workflowId: id, reason: data?.reason });
    };
    seams.rejectWorkflow = async (id: string, data?: { reason?: string }) => {
      resumes.push({ approved: false, workflowId: id, reason: data?.reason });
    };
  });

  return {
    stub,
    frames,
    resumes,
    model,
    inside: (fn) => runInDurableObject(stub, (agent: IncidentAgent) => fn(agent))
  };
};

/**
 * A stand-in for one connected client, to read per-connection replies off.
 *
 * `sent` holds only this app's frames. A real connection also receives the
 * SDK's own `cf_agent_*` protocol frames - identity and the MCP server list go
 * out before onConnect is even called - and those are the framework's, not part
 * of the bound five.
 */
const client = (): { connection: Connection; sent: ServerMessage[] } => {
  const sent: ServerMessage[] = [];
  const connection = {
    id: "test-client",
    send: (message: string) => {
      const frame = JSON.parse(message) as { type: string };
      if (!frame.type.startsWith("cf_agent_")) sent.push(frame as ServerMessage);
    }
  };
  return { connection: connection as unknown as Connection, sent };
};

const only = <T extends ServerMessage["type"]>(
  frames: ServerMessage[],
  type: T
): Extract<ServerMessage, { type: T }>[] =>
  frames.filter((frame): frame is Extract<ServerMessage, { type: T }> => frame.type === type);

/**
 * The incident and its timeline, asserted present.
 *
 * Goes through the stub rather than the instance so the RPC boundary - which
 * is how src/index.ts reads an incident - is the thing under test.
 */
const viewOf = async (h: Harness, incidentId: string): Promise<IncidentView> => {
  // Cast because TimelineEvent.meta is Record<string, unknown>, which the
  // DurableObjectStub RPC type mapping cannot prove serialisable and so erases
  // the whole return type. The value really does arrive; only the type is lost.
  const view = (await h.stub.getIncidentView(incidentId)) as IncidentView | null;
  expect(view).not.toBeNull();
  return view as IncidentView;
};

/** Drive one step edge through the agent's workflow callback. */
const progress = (
  agent: IncidentAgent,
  workflowId: string,
  step: WorkflowStepName,
  status: ProgressStatus,
  detail?: string
): Promise<void> =>
  agent.onWorkflowProgress("TRIAGE_WORKFLOW", workflowId, { step, status, detail });

/** Open an incident and take it to the point where a human must decide. */
const takeToApproval = async (h: Harness): Promise<string> => {
  const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
  await h.inside((agent) => progress(agent, "wf-test", "await-approval", "running"));
  return incidentId;
};

// ---------------------------------------------------------------------------

describe("opening an incident", () => {
  it("mints a bound id, classifies, stores the report and broadcasts incident-opened", async () => {
    const h = await room("open-ok", {
      replies: [classification("Checkout 5xx spike after 14:10 deploy", "sev1")]
    });

    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    expect(incidentId).toMatch(INCIDENT_ID);

    const view = await viewOf(h, incidentId);
    expect(view.incident.title).toBe("Checkout 5xx spike after 14:10 deploy");
    expect(view.incident.severity).toBe("sev1");
    expect(view.incident.workflowId).toBe("wf-test");
    expect(view.incident.status).toBe("triaging");
    // Epoch milliseconds on the wire, never an ISO string.
    expect(typeof view.incident.createdAt).toBe("number");

    expect(view.events.map((e) => e.kind)).toEqual(["human_message"]);
    expect(view.events[0]!.body).toBe(REPORT);

    const opened = only(h.frames, "incident-opened");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.data).toMatchObject({
      incidentId,
      title: "Checkout 5xx spike after 14:10 deploy",
      severity: "sev1",
      status: "new"
    });

    expect(only(h.frames, "timeline-event")).toHaveLength(1);
    expect(only(h.frames, "status-changed").map((f) => f.data.status)).toEqual(["triaging"]);

    // The report, and only the report, reached the model.
    expect(h.model.calls).toHaveLength(1);
    expect(h.model.calls[0]!.user).toContain("Checkout 5xx rate");
  });

  it("gives every frame the two-key envelope and an object payload", async () => {
    const h = await room("open-envelope");
    await h.inside((agent) => agent.openIncidentFromText(REPORT));

    expect(h.frames.length).toBeGreaterThan(0);
    for (const frame of h.frames) {
      expect(Object.keys(frame).sort()).toEqual(["data", "type"]);
      expect(typeof frame.data).toBe("object");
      expect(frame.data).not.toBeNull();
    }
  });

  it("appends to the live incident instead of opening a second one", async () => {
    const h = await room("open-twice", {
      replies: [classification("Checkout 5xx spike", "sev2")]
    });

    const first = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    const second = await h.inside((agent) => agent.openIncidentFromText("still happening"));

    expect(second.incidentId).toBe(first.incidentId);
    // One classification, so the second report did not re-open anything.
    expect(h.model.calls).toHaveLength(1);
    expect(only(h.frames, "incident-opened")).toHaveLength(1);

    const view = await viewOf(h, first.incidentId);
    // Filtered to the human's own messages. The timeline can also carry a
    // correlation event from the incident commander, which is real behaviour
    // and nothing to do with what this test is about.
    expect(
      view.events.filter((e) => e.kind === "human_message").map((e) => e.body)
    ).toEqual([REPORT, "still happening"]);
  });

  it("serialises two reports that arrive at once into one incident", async () => {
    const h = await room("open-race", {
      replies: [classification("Checkout 5xx spike", "sev1"), classification("second", "sev2")]
    });

    // Both calls start before either has finished classifying, which is the
    // window a Durable Object really does deliver a second request in.
    const [first, second] = await h.inside((agent) =>
      Promise.all([
        agent.openIncidentFromText(REPORT),
        agent.openIncidentFromText("me too, checkout is erroring")
      ])
    );

    expect(second.incidentId).toBe(first.incidentId);
    expect(only(h.frames, "incident-opened")).toHaveLength(1);
    expect(h.model.calls).toHaveLength(1);
    const view = await viewOf(h, first.incidentId);
    expect(view.events.map((e) => e.kind)).toEqual(["human_message", "human_message"]);
  });

  it("opens a new incident once the live one is terminal", async () => {
    const h = await room("open-after-terminal", {
      replies: [classification("First", "sev3"), classification("Second", "sev2")]
    });

    const first = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    await h.inside((agent) =>
      agent.onWorkflowComplete("TRIAGE_WORKFLOW", "wf-test", { update: "Resolved." })
    );
    const second = await h.inside((agent) => agent.openIncidentFromText("new outage"));

    expect(second.incidentId).not.toBe(first.incidentId);
    expect(only(h.frames, "incident-opened")).toHaveLength(2);
  });

  it("still opens the incident when classification fails, at sev3 and on the record", async () => {
    const h = await room("open-classify-fails", {
      replies: [new Error("Workers AI did not answer")]
    });

    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    const view = await viewOf(h, incidentId);

    expect(view.incident.severity).toBe("sev3");
    // The human's own first line, not invented prose.
    expect(view.incident.title).toBe(REPORT);

    const failure = view.events.find((e) => e.kind === "error");
    expect(failure).toBeDefined();
    expect(failure!.meta).toMatchObject({ code: "UPSTREAM_FAILED" });
    // The incident is still being triaged; a failed classification is not a
    // failed incident.
    expect(view.incident.status).toBe("triaging");
  });

  it("records a workflow that will not start and leaves the incident failed", async () => {
    const h = await room("open-no-workflow", { workflowId: null });

    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    expect(incidentId).toMatch(INCIDENT_ID);

    const view = await viewOf(h, incidentId);
    expect(view.incident.status).toBe("failed");
    expect(view.incident.workflowId).toBeNull();
    expect(view.events.some((e) => e.kind === "error")).toBe(true);
    expect(only(h.frames, "error")[0]!.data.code).toBe("UPSTREAM_FAILED");
  });
});

describe("the JSON API, through the Worker", () => {
  it("POST /api/incidents answers 201 with an id in the bound format", async () => {
    await room("http-open");

    const res = await SELF.fetch("https://example.com/api/incidents?room=http-open", {
      method: "POST",
      body: JSON.stringify({ text: REPORT })
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { incidentId: string };
    expect(body.incidentId).toMatch(INCIDENT_ID);

    const read = await SELF.fetch(
      `https://example.com/api/incidents/${body.incidentId}?room=http-open`
    );
    expect(read.status).toBe(200);
    const view = (await read.json()) as {
      incident: { id: string };
      events: { kind: string }[];
    };
    expect(view.incident.id).toBe(body.incidentId);
    // Exactly one human message. Other kinds (a commander correlation, say)
    // may legitimately accompany it.
    expect(view.events.filter((e) => e.kind === "human_message")).toHaveLength(1);
  });

  it("answers a decision on an incident that is not awaiting approval with 409 CONFLICT", async () => {
    const h = await room("http-conflict");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    const res = await SELF.fetch(
      `https://example.com/api/incidents/${incidentId}/decision?room=http-conflict`,
      { method: "POST", body: JSON.stringify({ approved: true }) }
    );

    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      error: { code: "CONFLICT", message: expect.stringContaining("triaging") }
    });
    // Refused, not applied.
    expect(h.resumes).toEqual([]);
  });

  it("answers a decision on an unknown incident with 404 NOT_FOUND", async () => {
    await room("http-missing");

    const res = await SELF.fetch(
      "https://example.com/api/incidents/inc_zzzz_0000/decision?room=http-missing",
      { method: "POST", body: JSON.stringify({ approved: true }) }
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

describe("relaying the workflow", () => {
  it("re-broadcasts a step edge as workflow-progress and stores it once", async () => {
    const h = await room("progress");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    h.frames.length = 0;

    await h.inside((agent) =>
      progress(agent, "wf-test", "collect-signals", "running", "reading the seeded signals")
    );

    expect(h.frames).toEqual([
      {
        type: "workflow-progress",
        data: {
          incidentId,
          workflowId: "wf-test",
          step: "collect-signals",
          status: "running",
          detail: "reading the seeded signals"
        }
      }
    ]);

    // Stored as a timeline row, but deliberately not also broadcast as one:
    // the UI would render the step twice.
    const view = await viewOf(h, incidentId);
    const stored = view.events.filter((e) => e.kind === "workflow_progress");
    expect(stored).toHaveLength(1);
    expect(stored[0]!.meta).toMatchObject({ step: "collect-signals", status: "running" });
  });

  it("moves the incident to awaiting_approval when await-approval reports running", async () => {
    const h = await room("progress-approval");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    h.frames.length = 0;

    await h.inside((agent) => progress(agent, "wf-test", "await-approval", "running"));

    const view = await viewOf(h, incidentId);
    expect(view.incident.status).toBe("awaiting_approval");
    expect(only(h.frames, "status-changed")).toEqual([
      { type: "status-changed", data: { incidentId, status: "awaiting_approval" } }
    ]);
  });

  it("drops a progress payload that is not the bound shape", async () => {
    const h = await room("progress-garbage");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    h.frames.length = 0;

    await h.inside(async (agent) => {
      await agent.onWorkflowProgress("TRIAGE_WORKFLOW", "wf-test", { step: "nope", status: "running" });
      await agent.onWorkflowProgress("TRIAGE_WORKFLOW", "wf-test", { step: "publish", status: "pending" });
      await agent.onWorkflowProgress("TRIAGE_WORKFLOW", "wf-test", "not an object");
    });

    expect(h.frames).toEqual([]);
    const view = await viewOf(h, incidentId);
    expect(view.events.some((e) => e.kind === "workflow_progress")).toBe(false);
  });

  it("publishes on completion and records what the workflow published", async () => {
    const h = await room("complete");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    await h.inside((agent) =>
      agent.onWorkflowComplete("TRIAGE_WORKFLOW", "wf-test", {
        update: "Checkout errors traced to the 14:10 deploy; rolled back."
      })
    );

    const view = await viewOf(h, incidentId);
    expect(view.incident.status).toBe("published");
    const published = view.events.find((e) => e.kind === "published_update");
    expect(published!.body).toContain("rolled back");
  });

  it("fails the incident on a workflow error and says so on the error frame", async () => {
    const h = await room("workflow-error");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    h.frames.length = 0;

    await h.inside((agent) =>
      agent.onWorkflowError("TRIAGE_WORKFLOW", "wf-test", "draft-update exhausted its retries")
    );

    const view = await viewOf(h, incidentId);
    expect(view.incident.status).toBe("failed");
    expect(only(h.frames, "error")).toEqual([
      {
        type: "error",
        data: { code: "UPSTREAM_FAILED", message: "draft-update exhausted its retries" }
      }
    ]);
  });
});

describe("the human decision", () => {
  it("approves, resumes the workflow and hands the incident back to triage", async () => {
    const h = await room("decide-approve");
    const incidentId = await takeToApproval(h);

    const result = await h.stub.submitDecision(incidentId, true, "Ship it");
    expect(result).toEqual({ ok: true });
    expect(h.resumes).toEqual([{ approved: true, workflowId: "wf-test", reason: "Ship it" }]);

    const view = await viewOf(h, incidentId);
    // Approval hands control back to the publish step, so the incident is
    // being worked on again rather than already published.
    expect(view.incident.status).toBe("triaging");
    const decision = view.events.find((e) => e.kind === "approval_decision");
    expect(decision!.body).toBe("Ship it");
    expect(decision!.meta).toMatchObject({ approved: true });
  });

  it("rejects terminally, and a later workflow error does not relabel it", async () => {
    const h = await room("decide-reject");
    const incidentId = await takeToApproval(h);

    const result = await h.stub.submitDecision(incidentId, false, "Wrong root cause");
    expect(result).toEqual({ ok: true });
    expect(h.resumes).toEqual([
      { approved: false, workflowId: "wf-test", reason: "Wrong root cause" }
    ]);
    expect((await viewOf(h, incidentId)).incident.status).toBe("rejected");

    // rejectWorkflow makes the workflow throw where it is paused, so the error
    // callback fires on the ordinary rejection path.
    await h.inside((agent) =>
      agent.onWorkflowError("TRIAGE_WORKFLOW", "wf-test", "WorkflowRejectedError: Wrong root cause")
    );
    expect((await viewOf(h, incidentId)).incident.status).toBe("rejected");
  });

  it("refuses a second decision on an incident it already settled", async () => {
    const h = await room("decide-twice");
    const incidentId = await takeToApproval(h);

    await h.stub.submitDecision(incidentId, false, "Wrong root cause");
    const again = await h.stub.submitDecision(incidentId, false, "Still wrong");

    expect(again).toEqual({
      ok: false,
      code: "CONFLICT",
      message: expect.stringContaining("rejected")
    });
    expect(h.resumes).toHaveLength(1);
  });

  it("returns a result union rather than throwing for an unknown incident", async () => {
    const h = await room("decide-missing");
    await expect(h.stub.submitDecision("inc_nope_0000", true)).resolves.toEqual({
      ok: false,
      code: "NOT_FOUND",
      message: expect.any(String)
    });
  });
});

describe("the chat frames", () => {
  it("opens an incident from a human-message frame", async () => {
    const h = await room("ws-human-message");
    const { connection, sent } = client();

    await h.inside((agent) =>
      agent.onMessage(connection, JSON.stringify({ type: "human-message", data: { text: REPORT } }))
    );

    const opened = only(h.frames, "incident-opened");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.data.incidentId).toMatch(INCIDENT_ID);
    expect(opened[0]!.data.severity).toBe("sev1");
    // Nothing went back to just this client: an opened incident is room news.
    expect(sent).toEqual([]);
  });

  it("applies approve and reject frames to the incident awaiting approval", async () => {
    const h = await room("ws-approve");
    const incidentId = await takeToApproval(h);
    const { connection, sent } = client();

    await h.inside((agent) =>
      agent.onMessage(
        connection,
        JSON.stringify({ type: "approve", data: { incidentId, reason: "Looks right" } })
      )
    );

    expect(h.resumes).toEqual([
      { approved: true, workflowId: "wf-test", reason: "Looks right" }
    ]);
    expect(sent).toEqual([]);
  });

  it("answers an unknown frame type with a BAD_REQUEST error frame, on that connection only", async () => {
    const h = await room("ws-unknown");
    const { connection, sent } = client();

    await h.inside((agent) =>
      agent.onMessage(connection, JSON.stringify({ type: "resolve", data: {} }))
    );

    expect(sent).toEqual([
      { type: "error", data: { code: "BAD_REQUEST", message: expect.stringContaining("resolve") } }
    ]);
    expect(h.frames).toEqual([]);
  });

  it("refuses a malformed frame, an empty human-message and a reason-less reject", async () => {
    const h = await room("ws-malformed");
    const { connection, sent } = client();

    await h.inside(async (agent) => {
      await agent.onMessage(connection, "not json at all");
      await agent.onMessage(connection, JSON.stringify({ type: "human-message" }));
      await agent.onMessage(connection, JSON.stringify({ type: "human-message", data: { text: "   " } }));
      await agent.onMessage(connection, JSON.stringify({ type: "reject", data: { incidentId: "inc_x_0000" } }));
    });

    expect(sent.map((f) => f.type)).toEqual(["error", "error", "error", "error"]);
    for (const frame of sent) {
      expect(frame.data).toMatchObject({ code: "BAD_REQUEST" });
    }
    // Nothing was opened and nothing was decided.
    expect(h.frames).toEqual([]);
    expect(h.resumes).toEqual([]);
  });

  it("ignores the SDK's own protocol frames instead of reporting them as mistakes", async () => {
    const h = await room("ws-protocol");
    const { connection, sent } = client();

    await h.inside((agent) =>
      agent.onMessage(connection, JSON.stringify({ type: "cf_agent_state", data: {} }))
    );

    expect(sent).toEqual([]);
    expect(h.frames).toEqual([]);
  });

  it("opens an incident over a real WebSocket, end to end through the Worker", async () => {
    // The acceptance statement, driven the way a browser drives it: the upgrade
    // goes through routeAgentRequest in src/index.ts, the frame goes over the
    // wire, and the incident-opened frame comes back on the same socket. The
    // seams are still replaced, so no neuron is spent and no Workflow is
    // created, but broadcasting is left real.
    await room("ws-live", { captureBroadcasts: false });

    const res = await SELF.fetch("https://example.com/agents/incident-agent/ws-live", {
      headers: { Upgrade: "websocket" }
    });
    expect(res.status).toBe(101);
    const socket = res.webSocket;
    expect(socket).not.toBeNull();
    socket!.accept();

    const frames: ServerMessage[] = [];
    const opened = new Promise<ServerMessage>((resolve, reject) => {
      const giveUp = setTimeout(() => reject(new Error("no incident-opened frame arrived")), 10_000);
      socket!.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const frame = JSON.parse(event.data) as ServerMessage;
        if (frame.type.startsWith("cf_agent_")) return;
        frames.push(frame);
        if (frame.type === "incident-opened") {
          clearTimeout(giveUp);
          resolve(frame);
        }
      });
    });

    socket!.send(JSON.stringify({ type: "human-message", data: { text: REPORT } }));
    const frame = await opened;

    expect(frame.type).toBe("incident-opened");
    expect(frame.data).toMatchObject({
      title: "Checkout 5xx spike",
      severity: "sev1",
      status: "new"
    });
    expect((frame.data as { incidentId: string }).incidentId).toMatch(INCIDENT_ID);
    socket!.close();
  });

  it("replays the latest incident to a client that connects late", async () => {
    const h = await room("ws-replay");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    await h.inside((agent) =>
      progress(agent, "wf-test", "collect-signals", "complete", "4 signals")
    );

    const { connection, sent } = client();
    await h.inside((agent) =>
      agent.onConnect(connection, {
        request: new Request("https://example.com/agents/incident-agent/ws-replay")
      })
    );

    expect(sent[0]).toEqual({
      type: "incident-opened",
      data: {
        incidentId,
        title: "Checkout 5xx spike",
        severity: "sev1",
        // The current status, so a late client knows whether to offer the
        // approve control.
        status: "triaging",
        createdAt: expect.any(Number)
      }
    });
    // A stored progress row replays as the frame the live path used, not as a
    // timeline-event, so a reloaded page sees the same sequence.
    expect(sent.map((f) => f.type).slice(0, 3)).toEqual([
      "incident-opened",
      "timeline-event",
      "workflow-progress"
    ]);
  });
});

describe("the recall RPC the workflow calls", () => {
  it("excludes the incident being triaged and finds one that shares keywords", async () => {
    const h = await room("recall");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    await h.inside((agent) => {
      // Written through the memory unit's own writer, with the agent's bound
      // sql tag, so this is the same row a published incident would leave.
      const sql = (agent as unknown as { db: Parameters<typeof rememberIncident>[0] }).db;
      rememberIncident(sql, {
        incidentId: "inc_past_0001",
        title: "Checkout 5xx after a deploy",
        severity: "sev1",
        keywords: "checkout deploy 5xx",
        resolution: "Rolled the deploy back.",
        createdAt: Date.now() - 86_400_000
      });
      rememberIncident(sql, {
        incidentId,
        title: "the incident being triaged",
        severity: "sev1",
        keywords: "checkout deploy 5xx",
        resolution: "not resolved yet",
        createdAt: Date.now()
      });
    });

    const hits = await h.stub.recallSimilarForTriage(incidentId, REPORT, 5);
    expect(hits.map((m) => m.incidentId)).toEqual(["inc_past_0001"]);
  });

  it("returns an empty list rather than throwing when there is nothing to recall", async () => {
    const h = await room("recall-empty");
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));
    await expect(h.stub.recallSimilarForTriage(incidentId, REPORT, 5)).resolves.toEqual([]);
  });
});

// ---------------------------------------------------------------------------

/**
 * The two kinds the console was built to draw and nothing ever sent.
 *
 * `hypothesis` and `draft_update` were declared in TIMELINE_EVENT_KINDS and
 * labelled in the UI from the first commit. Nothing emitted them, so the only
 * copy of either draft was the `detail` of a `workflow_progress` edge, which
 * the console routes to the step rail - a column about 200px wide. The result
 * was a 1,500-character hypothesis rendered as a ribbon taller than the
 * viewport beside a timeline that was 1,000px wide and empty.
 *
 * These tests pin the promotion, and pin the guard that keeps a replayed
 * Workflow instance from posting the same draft twice.
 */
describe("promoting the two drafts into the timeline", () => {
  const HYPOTHESIS = "[sev2] Orders Kafka consumer lag\nThe consumer group is rebalancing repeatedly.";
  const DRAFT = "Some orders are delayed. Our team is working on it.";

  const kinds = (view: IncidentView, kind: string) =>
    view.events.filter((e) => e.kind === kind);

  it("gives a completed hypothesis a timeline card of its own", async () => {
    const h = await room("promote-hypothesis", {
      replies: [classification("Orders Kafka consumer lag", "sev2")]
    });
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    await h.inside((agent) =>
      progress(agent, "wf-test", "draft-hypothesis", "complete", HYPOTHESIS)
    );

    const promoted = kinds(await viewOf(h, incidentId), "hypothesis");
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.body).toBe(HYPOTHESIS);
    expect(promoted[0]!.meta).toMatchObject({ step: "draft-hypothesis", workflowId: "wf-test" });
  });

  it("gives a completed status draft one too", async () => {
    const h = await room("promote-draft", {
      replies: [classification("Orders Kafka consumer lag", "sev2")]
    });
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    await h.inside((agent) => progress(agent, "wf-test", "draft-update", "complete", DRAFT));

    const promoted = kinds(await viewOf(h, incidentId), "draft_update");
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.body).toBe(DRAFT);
  });

  /**
   * The one that matters in production. A Workflow instance that is resumed
   * replays its cached steps and re-reports every edge it already reported -
   * ordinary behaviour, not a fault. Unguarded, the hypothesis appears twice
   * for one triage, and the timeline claims the agent drafted it twice.
   */
  it("does not post the draft again when the instance replays its steps", async () => {
    const h = await room("promote-replay", {
      replies: [classification("Orders Kafka consumer lag", "sev2")]
    });
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    await h.inside(async (agent) => {
      await progress(agent, "wf-test", "draft-hypothesis", "complete", HYPOTHESIS);
      await progress(agent, "wf-test", "draft-update", "complete", DRAFT);
      // The replay: every edge again, in order, as the runtime re-reports them.
      await progress(agent, "wf-test", "draft-hypothesis", "complete", HYPOTHESIS);
      await progress(agent, "wf-test", "draft-update", "complete", DRAFT);
    });

    const view = await viewOf(h, incidentId);
    expect(kinds(view, "hypothesis")).toHaveLength(1);
    expect(kinds(view, "draft_update")).toHaveLength(1);
    // The progress events themselves are NOT deduped: the rail keys them by
    // step and overwrites, and the stored edges are the instance's real
    // history. Only the promoted cards are once-per-incident.
    expect(kinds(view, "workflow_progress").length).toBeGreaterThan(2);
  });

  it("promotes nothing from a running edge, or a complete one with no text", async () => {
    const h = await room("promote-nothing", {
      replies: [classification("Orders Kafka consumer lag", "sev2")]
    });
    const { incidentId } = await h.inside((agent) => agent.openIncidentFromText(REPORT));

    await h.inside(async (agent) => {
      await progress(agent, "wf-test", "draft-hypothesis", "running", "thinking...");
      await progress(agent, "wf-test", "draft-update", "complete");
      // A step that is not one of the two is never promoted, whatever it says.
      await progress(agent, "wf-test", "collect-signals", "complete", "three signals");
    });

    const view = await viewOf(h, incidentId);
    expect(kinds(view, "hypothesis")).toHaveLength(0);
    expect(kinds(view, "draft_update")).toHaveLength(0);
  });
});
