// Minimal MCP server (Streamable HTTP, JSON responses) so agents reach agentmem
// as tools through the Dataassit gateway instead of raw HTTP. Each tool maps onto
// an existing REST route and is executed in-process with the caller's own key,
// so MCP calls get exactly the same auth, tenancy and guarantees as REST calls.

import type { Hono } from "hono";

type Tool = { name: string; description: string; inputSchema: any; route: (a: any) => { method: string; path: string; body?: any } };
const S = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (d: string) => ({ type: "string", description: d });
const enc = encodeURIComponent;

export const TOOLS: Tool[] = [
  { name: "context", description: "Load what agents know before thinking: client facts + ticket facts + recent timeline, rendered as a prompt. Call this first.",
    inputSchema: S({ ticketId: str("ticket id, e.g. CW-1234"), clientId: str("client id (optional if the ticket has one)") }),
    route: a => ({ method: "GET", path: `/v1/context?${new URLSearchParams({ ...(a.ticketId ? { ticket: a.ticketId } : {}), ...(a.clientId ? { client: a.clientId } : {}) })}` }) },
  { name: "ticket_note", description: "Append notes/facts to a ticket's timeline (any agent may add notes).",
    inputSchema: S({ ticketId: str("ticket id"), agent: str("your agent name"), text: str("note text"), clientId: str("client id (first write links the ticket to the client)") }, ["ticketId", "agent", "text"]),
    route: a => ({ method: "POST", path: `/v1/tickets/${enc(a.ticketId)}/entries`, body: { agent: a.agent, clientId: a.clientId, entries: [{ type: "note", body: a.text }] } }) },
  { name: "ticket_get", description: "Read a ticket's memory: status, lease, facts, timeline.", inputSchema: S({ ticketId: str("ticket id") }, ["ticketId"]),
    route: a => ({ method: "GET", path: `/v1/tickets/${enc(a.ticketId)}` }) },
  { name: "client_learn", description: "Save a durable fact about a client so every future ticket for that client sees it.",
    inputSchema: S({ clientId: str("client id"), key: str("fact name"), value: { description: "fact value (any JSON)" }, source: str("where it came from, e.g. the ticket id") }, ["clientId", "key", "value"]),
    route: a => ({ method: "PUT", path: `/v1/clients/${enc(a.clientId)}/facts`, body: { facts: [{ key: a.key, value: a.value, source: a.source }] } }) },
  { name: "run_start", description: "Start a durable agent run. Returns runId and attempt. Heartbeat at least every heartbeatSec or the watchdog marks the run stalled and dispatches a resume.",
    inputSchema: S({ runId: str("optional stable id"), agent: str("agent name"), worker: str("this worker/session id"), ticketId: str("ticket id"), clientId: str("client id"), goal: str("goal"), heartbeatSec: { type: "number" } }, ["agent", "worker"]),
    route: a => ({ method: "POST", path: "/v1/runs", body: a }) },
  { name: "run_step_get", description: "Before doing a step's side effect, check whether any attempt already did it (done=true returns the saved output — skip the side effect).",
    inputSchema: S({ runId: str("run id"), key: str("step key") }, ["runId", "key"]),
    route: a => ({ method: "GET", path: `/v1/runs/${enc(a.runId)}/steps/${enc(a.key)}` }) },
  { name: "run_step_commit", description: "Record a completed step's output (first commit wins). Fails with 409 if another worker has taken over this run.",
    inputSchema: S({ runId: str("run id"), worker: str("worker id"), attempt: { type: "number" }, key: str("step key"), output: { description: "step output (any JSON)" } }, ["runId", "worker", "attempt", "key"]),
    route: a => ({ method: "PUT", path: `/v1/runs/${enc(a.runId)}/steps/${enc(a.key)}`, body: { worker: a.worker, attempt: a.attempt, output: a.output } }) },
  { name: "run_heartbeat", description: "Tell the watchdog this worker is alive. 409 means you were superseded — stop.",
    inputSchema: S({ runId: str("run id"), worker: str("worker id"), attempt: { type: "number" } }, ["runId", "worker", "attempt"]),
    route: a => ({ method: "POST", path: `/v1/runs/${enc(a.runId)}/heartbeat`, body: { worker: a.worker, attempt: a.attempt } }) },
  { name: "run_resume", description: "Take over a stalled run (from dispatch_pull). Returns the new attempt number and the steps already completed — do not redo those.",
    inputSchema: S({ runId: str("run id"), worker: str("your worker id") }, ["runId", "worker"]),
    route: a => ({ method: "POST", path: `/v1/runs/${enc(a.runId)}/resume`, body: { worker: a.worker } }) },
  { name: "run_finish", description: "Finish the run; it reports itself onto the ticket timeline and later deletes itself.",
    inputSchema: S({ runId: str("run id"), worker: str("worker id"), attempt: { type: "number" }, result: { description: "result (any JSON)" }, failed: { type: "boolean" } }, ["runId", "worker", "attempt"]),
    route: a => ({ method: "POST", path: `/v1/runs/${enc(a.runId)}/finish`, body: { worker: a.worker, attempt: a.attempt, result: a.result, failed: a.failed } }) },
  { name: "run_get", description: "Read a run: status, attempt, completed steps, events.", inputSchema: S({ runId: str("run id") }, ["runId"]),
    route: a => ({ method: "GET", path: `/v1/runs/${enc(a.runId)}` }) },
  { name: "dispatch_pull", description: "Pull resume notices for stalled runs (optionally only for one agent name). Each notice names a runId to resume.",
    inputSchema: S({ agent: str("agent name filter"), max: { type: "number" } }),
    route: a => ({ method: "GET", path: `/v1/dispatch?max=${a.max ?? 5}${a.agent ? `&agent=${enc(a.agent)}` : ""}` }) },
];

export function mountMcp(app: Hono<any>, build: string) {
  app.post("/mcp", async c => {
    const msg: any = await c.req.json().catch(() => null);
    const reply = (result: any) => c.json({ jsonrpc: "2.0", id: msg?.id ?? null, result });
    const fail = (code: number, message: string) => c.json({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0") return fail(-32600, "invalid request");
    if (msg.id === undefined) return c.body(null, 202);   // notification (e.g. notifications/initialized)
    switch (msg.method) {
      case "initialize":
        return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "agentmem", version: build },
          instructions: "Durable memory for agents. Call context first; use run_step_get before any side effect and run_step_commit after it." });
      case "ping": return reply({});
      case "tools/list": return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const t = TOOLS.find(x => x.name === msg.params?.name);
        if (!t) return fail(-32602, `unknown tool ${msg.params?.name}`);
        const r = t.route(msg.params?.arguments ?? {});
        const res = await app.fetch(new Request(new URL(r.path, c.req.url), {
          method: r.method,
          headers: { authorization: c.req.header("authorization") ?? "", "content-type": "application/json" },
          body: r.body === undefined ? undefined : JSON.stringify(r.body),
        }), c.env, c.executionCtx);
        const text = await res.text();
        return reply({ content: [{ type: "text", text: `HTTP ${res.status}\n${text}` }], isError: res.status >= 400 && res.status !== 423 });
      }
      default: return fail(-32601, `method not found: ${msg.method}`);
    }
  });
  app.get("/mcp", c => c.json({ error: "use POST (Streamable HTTP, JSON responses)" }, 405));
}
