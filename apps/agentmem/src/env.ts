import type { TicketMemory } from "./ticket";
import type { ClientMemory } from "./client";
import type { AgentRun } from "./run";
import type { DispatchInbox } from "./inbox";

export interface Env {
  TICKET: DurableObjectNamespace<TicketMemory>;
  CLIENT: DurableObjectNamespace<ClientMemory>;
  RUN: DurableObjectNamespace<AgentRun>;
  INBOX: DurableObjectNamespace<DispatchInbox>;
  KEYS: KVNamespace;                 // key:{sha256(apiKey)} -> {tenant,name};  clienttomb:{tenant}:{client} -> ts
  TICKET_IDLE_SECONDS: string;       // open ticket with no activity self-deletes after this
  CLIENT_IDLE_SECONDS: string;       // client memory with no activity self-deletes after this
  CLIENT_CHECK_SECONDS: string;      // how often tickets check whether their client was offboarded
  TICKET_RPS: string;                // per-ticket write budget (blast-radius guard)
  MAX_DISPATCHES: string;            // watchdog re-dispatches before a stalled run is marked failed
}

export const sec = (s: string | undefined, d: number) => (Number(s) || d) * 1000;
export const now = () => Date.now();

export async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}

export const names = {
  ticket: (t: string, id: string) => `t:${t}:${id}`,
  client: (t: string, id: string) => `c:${t}:${id}`,
  run: (t: string, id: string) => `r:${t}:${id}`,
  inbox: (t: string) => `inbox:${t}`,
};

/** Has this client been offboarded? (one KV record, edge-cached) */
export async function clientTombstone(env: Env, tenant: string, client: string): Promise<number | null> {
  const v = await env.KEYS.get(`clienttomb:${tenant}:${client}`, { cacheTtl: 60 });
  return v ? Number(v) : null;
}
