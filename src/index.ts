/**
 * The Worker: one entry point for the chat page, the agent WebSocket and the
 * JSON API.
 *
 * Routing order is a bound decision and it is the whole behaviour of this file:
 *
 *   1. routeAgentRequest  - the agent WebSocket at /agents/incident-agent/:room
 *   2. the /api/* table   - explicit, so the flow is demonstrable with curl
 *   3. env.ASSETS         - the chat page
 *
 * An unmatched path under /api/ returns NOT_FOUND rather than falling through
 * to assets. Falling through would serve the HTML page with status 200 to a
 * fetch expecting JSON, which surfaces as a confusing parse error in the
 * browser rather than as the 404 it actually is.
 */
import { getAgentByName, routeAgentRequest } from "agents";
import { jsonError } from "./shared/types.js";
import { COMMANDER_INSTANCE_NAME } from "./fleet/index.js";
import type { IncidentCommander } from "./fleet/index.js";
import type { IncidentAgent } from "./agent/incident-agent.js";

export { IncidentAgent } from "./agent/incident-agent.js";
export { TriageWorkflow } from "./workflow/triage-workflow.js";
export { IncidentCommander } from "./fleet/index.js";

/** One agent instance per chat room; the room holds the shared recall memory. */
const roomOf = (url: URL): string => url.searchParams.get("room") ?? "default";

const agentFor = (env: Env, room: string) =>
  getAgentByName<Env, IncidentAgent>(env.IncidentAgent, room);

const readJson = async <T>(request: Request): Promise<T | null> => {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // 1. The agent's own routes, including the WebSocket upgrade.
    const routed = await routeAgentRequest(request, env);
    if (routed) return routed;

    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname.startsWith("/api/")) {
      // GET /api/fleet -> 200. The commander's view across every room.
      // Read-only and model-free, so a browser may poll it without spending
      // anything, which is what makes the second agent visible at all.
      if (pathname === "/api/fleet" && request.method === "GET") {
        const commander = await getAgentByName<Env, IncidentCommander>(
          env.IncidentCommander,
          COMMANDER_INSTANCE_NAME
        );
        return Response.json(await commander.getFleetView());
      }

      // GET /api/health -> 200
      if (pathname === "/api/health" && request.method === "GET") {
        return Response.json({ ok: true, name: "triageon" });
      }

      // POST /api/incidents -> 201 { incidentId }
      if (pathname === "/api/incidents" && request.method === "POST") {
        const body = await readJson<{ text?: unknown }>(request);
        if (!body || typeof body.text !== "string" || body.text.trim() === "") {
          return jsonError("BAD_REQUEST", "Body must be {\"text\": \"<the report>\"}.");
        }
        const agent = await agentFor(env, roomOf(url));
        const { incidentId } = await agent.openIncidentFromText(body.text);
        return Response.json({ incidentId }, { status: 201 });
      }

      const incidentMatch = /^\/api\/incidents\/([^/]+)(\/decision)?$/.exec(pathname);
      if (incidentMatch) {
        const incidentId = decodeURIComponent(incidentMatch[1]!);
        const isDecision = incidentMatch[2] !== undefined;

        // GET /api/incidents/:id -> 200 { incident, events }
        if (!isDecision && request.method === "GET") {
          const agent = await agentFor(env, roomOf(url));
          const view = await agent.getIncidentView(incidentId);
          if (!view) return jsonError("NOT_FOUND", `No incident ${incidentId}.`);
          return Response.json(view);
        }

        // POST /api/incidents/:id/decision -> 202 { ok: true }
        if (isDecision && request.method === "POST") {
          const body = await readJson<{ approved?: unknown; reason?: unknown }>(request);
          if (!body || typeof body.approved !== "boolean") {
            return jsonError(
              "BAD_REQUEST",
              "Body must be {\"approved\": true|false, \"reason\"?: \"...\"}."
            );
          }
          const reason = typeof body.reason === "string" ? body.reason : undefined;
          if (body.approved === false && (reason === undefined || reason.trim() === "")) {
            return jsonError("BAD_REQUEST", "A rejection needs a reason.");
          }
          const agent = await agentFor(env, roomOf(url));
          const result = await agent.submitDecision(incidentId, body.approved, reason);
          if (!result.ok) return jsonError(result.code, result.message);
          return Response.json({ ok: true }, { status: 202 });
        }
      }

      return jsonError("NOT_FOUND", `No API route for ${request.method} ${pathname}.`);
    }

    // 3. The chat page and anything else static.
    return env.ASSETS.fetch(request);
  }
} satisfies ExportedHandler<Env>;
