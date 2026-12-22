// agentmem — durable memory for agents: one DO per ticket, per client, per run.
// Auth: Authorization: Bearer am_… (hash looked up in KV -> tenant). Every
// object name is tenant-scoped, so tenants can never see each other's state.

import { Hono } from "hono";
import { type Env, sha256, names } from "./env";
import type { Entry } from "./ticket";
import type { Fact } from "./client";

import { mountMcp } from "./mcp";
export { TicketMemory } from "./ticket";
export { ClientMemory } from "./client";
export { AgentRun } from "./run";
export { DispatchInbox } from "./inbox";

const BUILD = "2026-12-21.2";
type H = { Bindings: Env; Variables: { tenant: string; keyName: string } };
const app = new Hono<H>();
const ID = /^[\w.@:-]{1,128}$/;

app.get("/", c => c.json({ service: "agentmem", build: BUILD, docs: "see README — /v1/tickets, /v1/clients, /v1/runs, /v1/dispatch, /v1/context" }));
app.get("/health", c => c.json({ ok: true, service: "agentmem", build: BUILD }));

const auth = async (c: any, next: any) => {
  const k = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!k.startsWith("am_")) return c.json({ error: "Authorization: Bearer am_… required" }, 401);
  const rec = await (c.env as Env).KEYS.get<{ tenant: string; name: string }>(`key:${await sha256(k)}`, { type: "json", cacheTtl: 60 });
  if (!rec) return c.json({ error: "invalid key" }, 401);
  c.set("tenant", rec.tenant); c.set("keyName", rec.name);
  for (const [, v] of Object.entries((c.req.param() ?? {}) as Record<string, string>)) if (v && !ID.test(v)) return c.json({ error: "bad id" }, 400);
  await next();
};
app.use("/v1/*", auth);
app.use("/mcp", auth);

const body = async (c: any) => (await c.req.json().catch(() => null)) ?? {};
const send = (c: any, r: any) => (r && r.ok === false ? c.json({ error: r.error }, r.status ?? 400) : c.json(r));
const T = (c: any, id: string) => c.env.TICKET.getByName(names.ticket(c.get("tenant"), id));
const C = (c: any, id: string) => c.env.CLIENT.getByName(names.client(c.get("tenant"), id));
const R = (c: any, id: string) => c.env.RUN.getByName(names.run(c.get("tenant"), id));

// ---------------- tickets ----------------
app.post("/v1/tickets/:id/entries", async c => {
  const b = await body(c);
  if (!b.agent || !Array.isArray(b.entries) || !b.entries.length || b.entries.length > 100) return c.json({ error: "agent + entries[1..100] required" }, 400);
  if (b.clientId && !ID.test(b.clientId)) return c.json({ error: "bad clientId" }, 400);
  return send(c, await T(c, c.req.param("id")).append(c.get("tenant"), c.req.param("id"), String(b.agent), b.entries as Entry[],
    { clientId: b.clientId, title: b.title, leaseToken: b.leaseToken }));
});
app.post("/v1/tickets/:id/claim", async c => {
  const b = await body(c); if (!b.agent) return c.json({ error: "agent required" }, 400);
  const r = await T(c, c.req.param("id")).claim(c.get("tenant"), c.req.param("id"), String(b.agent), Number(b.ttlSec ?? 300), b.clientId);
  return c.json(r, r.granted ? 200 : 423);
});
app.post("/v1/tickets/:id/release", async c => { const b = await body(c); return c.json(await T(c, c.req.param("id")).release(String(b.agent), Number(b.token))); });
app.post("/v1/tickets/:id/close", async c => {
  const b = await body(c);
  return send(c, await T(c, c.req.param("id")).close(String(b.agent ?? "unknown"), String(b.resolution ?? ""), Number(b.retentionSec ?? 30 * 86400)));
});
app.get("/v1/tickets/:id", async c => { const r = await T(c, c.req.param("id")).read(Number(c.req.query("limit") ?? 50)); return r ? c.json(r) : c.json({ error: "not found" }, 404); });
app.delete("/v1/tickets/:id", async c => c.json(await T(c, c.req.param("id")).erase()));

// ---------------- clients ----------------
app.put("/v1/clients/:id/facts", async c => {
  const b = await body(c); if (!Array.isArray(b.facts) || !b.facts.length) return c.json({ error: "facts[] required" }, 400);
  return c.json(await C(c, c.req.param("id")).upsertFacts(c.get("tenant"), c.req.param("id"), b.facts as Fact[]));
});
app.get("/v1/clients/:id", async c => { const r = await C(c, c.req.param("id")).read(); return r ? c.json(r) : c.json({ error: "not found" }, 404); });
// Offboard: erase client memory + ONE tombstone; every ticket for this client deletes itself on its next check.
app.delete("/v1/clients/:id", async c => {
  const id = c.req.param("id"), at = Date.now();
  await c.env.KEYS.put(`clienttomb:${c.get("tenant")}:${id}`, String(at), { expirationTtl: 400 * 86400 });
  await C(c, id).erase();
  return c.json({ offboarded: true, tombstonedAt: at, note: `tickets for ${id} self-delete within ${c.env.CLIENT_CHECK_SECONDS}s` });
});

// ---------------- runs ----------------
app.post("/v1/runs", async c => {
  const b = await body(c);
  if (!b.agent || !b.worker) return c.json({ error: "agent + worker required" }, 400);
  const runId = b.runId ?? `run-${crypto.randomUUID()}`;
  if (!ID.test(runId)) return c.json({ error: "bad runId" }, 400);
  const r = await R(c, runId).start(c.get("tenant"), runId, b);
  if (r.ok && b.ticketId) await T(c, b.ticketId).linkRun(runId);
  return r.ok ? c.json({ runId, ...r }, 201) : send(c, r);
});
app.post("/v1/runs/:id/heartbeat", async c => { const b = await body(c); return send(c, await R(c, c.req.param("id")).beat(String(b.worker), Number(b.attempt))); });
app.get("/v1/runs/:id/steps/:key", async c => c.json(await R(c, c.req.param("id")).getStep(c.req.param("key"))));
app.put("/v1/runs/:id/steps/:key", async c => { const b = await body(c); return send(c, await R(c, c.req.param("id")).commitStep(String(b.worker), Number(b.attempt), c.req.param("key"), b.output)); });
app.post("/v1/runs/:id/resume", async c => { const b = await body(c); return send(c, await R(c, c.req.param("id")).resume(String(b.worker))); });
app.post("/v1/runs/:id/finish", async c => { const b = await body(c); return send(c, await R(c, c.req.param("id")).finish(String(b.worker), Number(b.attempt), b.result, !!b.failed)); });
app.get("/v1/runs/:id", async c => { const r = await R(c, c.req.param("id")).read(); return r ? c.json(r) : c.json({ error: "not found" }, 404); });

// ---------------- dispatch (stalled runs waiting for a worker) ----------------
app.get("/v1/dispatch", async c => c.json(await c.env.INBOX.getByName(names.inbox(c.get("tenant"))).pull(Number(c.req.query("max") ?? 10), c.req.query("agent"))));
app.get("/v1/dispatch/peek", async c => c.json(await c.env.INBOX.getByName(names.inbox(c.get("tenant"))).peek()));

// ---------------- context: what an agent should load before it thinks ----------------
app.get("/v1/context", async c => {
  const ticketId = c.req.query("ticket"), clientQ = c.req.query("client");
  if (ticketId && !ID.test(ticketId)) return c.json({ error: "bad ticket" }, 400);
  const ticket = ticketId ? await T(c, ticketId).read(30) : null;
  const clientId = clientQ ?? ticket?.clientId ?? null;
  if (clientId && !ID.test(clientId)) return c.json({ error: "bad client" }, 400);
  const client = clientId ? await C(c, clientId).read() : null;
  const lines: string[] = [];
  if (client) lines.push(`# Client ${clientId}`, ...client.facts.map((f: any) => `- ${f.key}: ${JSON.stringify(f.value)}`));
  if (ticket) {
    lines.push(`# Ticket ${ticketId} — ${ticket.title ?? ""} [${ticket.status}]`,
      ...Object.entries(ticket.facts).map(([k, v]) => `- ${k}: ${JSON.stringify(v)}`),
      `## Recent timeline (${ticket.entries} entries total)`,
      ...ticket.timeline.map((e: any) => `- #${e.seq} ${e.agent} ${e.type}: ${typeof e.body === "string" ? e.body : JSON.stringify(e.body)}`));
    if (ticket.lease) lines.push(`(currently leased by ${ticket.lease.agent})`);
  }
  return c.json({ client, ticket, prompt: lines.join("\n") });
});

mountMcp(app, BUILD);

export default app;
