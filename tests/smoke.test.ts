/**
 * Integration smoke checks for the Worker shell itself: routing order, the
 * bound error shape, and that the Durable Object and Workflow bindings are
 * really wired. Owned by the entry point, not by any one unit, and asserts
 * nothing about a unit's internals.
 */
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";

describe("worker shell", () => {
  it("serves the chat page through the ASSETS binding", async () => {
    const res = await SELF.fetch("https://example.com/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("answers the health route", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, name: "triageon" });
  });

  it("404s an unknown /api path in the bound error shape instead of serving the page", async () => {
    const res = await SELF.fetch("https://example.com/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({
      error: { code: "NOT_FOUND", message: expect.any(String) }
    });
  });

  it("rejects a malformed open-incident body with BAD_REQUEST", async () => {
    const res = await SELF.fetch("https://example.com/api/incidents", {
      method: "POST",
      body: JSON.stringify({ nope: 1 })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("rejects a rejection with no reason", async () => {
    const res = await SELF.fetch("https://example.com/api/incidents/inc_x_0000/decision", {
      method: "POST",
      body: JSON.stringify({ approved: false })
    });
    expect(res.status).toBe(400);
  });

  it("boots the Durable Object with working sqlite", async () => {
    const stub = env.IncidentAgent.get(env.IncidentAgent.idFromName("smoke"));
    const rows = await runInDurableObject(stub, (instance) => {
      // `sql` must stay bound: the SDK implements it as a class method that
      // reads this.ctx.storage, so calling it detached from the instance throws.
      const agent = instance as unknown as {
        sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[];
      };
      const sql = agent.sql.bind(agent);
      sql`CREATE TABLE IF NOT EXISTS smoke (a INTEGER)`;
      sql`INSERT INTO smoke (a) VALUES (${7})`;
      return sql<{ a: number }>`SELECT a FROM smoke`;
    });
    expect(rows).toEqual([{ a: 7 }]);
  });

  it("exposes the workflow binding", () => {
    expect(env.TRIAGE_WORKFLOW).toBeDefined();
  });
});
