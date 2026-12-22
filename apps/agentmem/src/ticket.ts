// TicketMemory — one DO per ticket.
// - Append-only timeline every agent writes to (single-threaded => total order, no lost writes)
// - Lease: only the agent holding the ticket may change its status/assignment
// - Self-cleanup with ONE alarm: earliest of (closed + retention, idle TTL, next client-offboard check)
// - Blast radius: a runaway agent hammering one ticket gets 429s; other tickets don't notice

import { DurableObject } from "cloudflare:workers";
import { type Env, sec, now, clientTombstone } from "./env";

export type Entry = { type: string; body: unknown };
type Lease = { agent: string; until: number; token: number };
type Meta = {
  tenant: string; ticketId: string; clientId: string | null; title: string | null;
  status: string; createdAt: number; lastActiveAt: number;
  closedAt?: number; retentionMs?: number; resolution?: string;
  lease?: Lease; leaseSeq: number; runs: string[]; nextClientCheckAt: number;
};

export class TicketMemory extends DurableObject<Env> {
  private sql: SqlStorage;
  private m: Meta | null = null;
  private tokens = 0; private refill = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => { this.schema(); this.m = (await ctx.storage.get<Meta>("meta")) ?? null; });
  }
  private schema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, type TEXT, body TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS facts (k TEXT PRIMARY KEY, v TEXT, agent TEXT, updated_at INTEGER);`);
  }
  private allow() {
    const rps = Number(this.env.TICKET_RPS || 30), t = now();
    if (!this.refill) { this.tokens = rps; this.refill = t; }
    this.tokens = Math.min(rps, this.tokens + ((t - this.refill) / 1000) * rps); this.refill = t;
    if (this.tokens < 1) return false; this.tokens--; return true;
  }
  private async save() { await this.ctx.storage.put("meta", this.m); await this.schedule(); }
  private async schedule() {
    const m = this.m!; const c = [m.lastActiveAt + sec(this.env.TICKET_IDLE_SECONDS, 90 * 86400)];
    if (m.closedAt != null) c.push(m.closedAt + (m.retentionMs ?? 0));
    if (m.clientId) c.push(m.nextClientCheckAt);
    await this.ctx.storage.setAlarm(Math.min(...c));
  }
  private ensure(tenant: string, ticketId: string, clientId?: string | null, title?: string | null) {
    if (this.m) {
      if (clientId && !this.m.clientId) this.m.clientId = clientId;
      if (title && !this.m.title) this.m.title = title;
      return;
    }
    const t = now();
    this.m = { tenant, ticketId, clientId: clientId ?? null, title: title ?? null, status: "open", createdAt: t, lastActiveAt: t,
      leaseSeq: 0, runs: [], nextClientCheckAt: t + sec(this.env.CLIENT_CHECK_SECONDS, 3600) };
  }
  private log(agent: string, type: string, body: unknown) {
    this.sql.exec(`INSERT INTO timeline (agent, type, body, ts) VALUES (?, ?, ?, ?)`, agent, type, JSON.stringify(body ?? null), now());
  }
  private leaseHolder() { const l = this.m?.lease; return l && l.until > now() ? l : null; }

  // ---------------- RPC ----------------

  async append(tenant: string, ticketId: string, agent: string, entries: Entry[], opts: { clientId?: string; title?: string; leaseToken?: number } = {}) {
    if (this.m?.closedAt != null) return { ok: false as const, status: 409, error: "ticket closed" };
    if (!this.allow()) return { ok: false as const, status: 429, error: "ticket is hot, slow down" };
    this.ensure(tenant, ticketId, opts.clientId, opts.title);
    const needsLease = entries.some(e => e.type === "status" || e.type === "assign");
    if (needsLease) {
      const l = this.leaseHolder();
      if (!l || l.agent !== agent || l.token !== opts.leaseToken) return { ok: false as const, status: 423, error: "status/assign changes need the ticket lease" };
    }
    let last = 0;
    this.ctx.storage.transactionSync(() => {
      for (const e of entries) {
        this.log(agent, e.type, e.body);
        if (e.type === "status") this.m!.status = String(e.body);
        if (e.type === "fact" && e.body && typeof e.body === "object") {
          const { key, value } = e.body as { key: string; value: unknown };
          this.sql.exec(`INSERT OR REPLACE INTO facts (k, v, agent, updated_at) VALUES (?, ?, ?, ?)`, key, JSON.stringify(value), agent, now());
        }
      }
      last = this.sql.exec<{ s: number }>(`SELECT MAX(seq) s FROM timeline`).one().s;
    });
    this.m!.lastActiveAt = now();
    await this.save();
    return { ok: true as const, seq: last };
  }

  /** Exclusive work lease with a fencing token. Expired leases can be taken over. */
  async claim(tenant: string, ticketId: string, agent: string, ttlSec: number, clientId?: string) {
    if (this.m?.closedAt != null) return { granted: false, error: "ticket closed" };
    this.ensure(tenant, ticketId, clientId);
    const cur = this.leaseHolder();
    if (cur && cur.agent !== agent) return { granted: false, heldBy: cur.agent, until: cur.until };
    const token = cur?.agent === agent ? cur.token : ++this.m!.leaseSeq;
    this.m!.lease = { agent, until: now() + Math.min(Math.max(ttlSec, 5), 3600) * 1000, token };
    if (!cur) this.log(agent, "lease", { action: "claimed", token, previous: this.m!.lease ? undefined : null });
    this.m!.lastActiveAt = now();
    await this.save();
    return { granted: true, token, until: this.m!.lease.until };
  }

  async release(agent: string, token: number) {
    const l = this.leaseHolder();
    if (!l || l.agent !== agent || l.token !== token) return { released: false };
    this.m!.lease = undefined; this.log(agent, "lease", { action: "released", token });
    await this.save();
    return { released: true };
  }

  async linkRun(runId: string) {
    if (!this.m) return;
    if (!this.m.runs.includes(runId)) this.m.runs = [...this.m.runs.slice(-49), runId];
    await this.save();
  }

  async close(agent: string, resolution: string, retentionSec: number) {
    if (!this.m) return { ok: false, error: "not found" };
    if (this.m.closedAt != null) return { ok: true, already: true, deletesAt: this.m.closedAt + (this.m.retentionMs ?? 0) };
    this.m.closedAt = now(); this.m.status = "closed"; this.m.resolution = resolution;
    this.m.retentionMs = Math.min(Math.max(retentionSec, 5), 400 * 86400) * 1000; this.m.lease = undefined;
    this.log(agent, "close", { resolution, retentionSec });
    await this.save();
    return { ok: true, deletesAt: this.m.closedAt + this.m.retentionMs };
  }

  async read(limit = 50) {
    if (!this.m) return null;
    const timeline = this.sql.exec<{ seq: number; agent: string; type: string; body: string; ts: number }>(
      `SELECT * FROM timeline ORDER BY seq DESC LIMIT ?`, limit).toArray().reverse().map(r => ({ ...r, body: JSON.parse(r.body) }));
    const facts = Object.fromEntries(this.sql.exec<{ k: string; v: string }>(`SELECT k, v FROM facts`).toArray().map(r => [r.k, JSON.parse(r.v)]));
    const count = this.sql.exec<{ n: number }>(`SELECT COUNT(*) n FROM timeline`).one().n;
    const { leaseSeq, nextClientCheckAt, ...meta } = this.m;
    const lease = this.leaseHolder();
    const deletesAt = Math.min(this.m.lastActiveAt + sec(this.env.TICKET_IDLE_SECONDS, 90 * 86400),
      this.m.closedAt != null ? this.m.closedAt + (this.m.retentionMs ?? 0) : Infinity);
    return { ...meta, lease: lease ? { agent: lease.agent, until: lease.until } : null, deletesAt, entries: count, facts, timeline };
  }

  async erase() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); this.m = null; this.schema(); return { erased: true }; }

  async alarm() {
    const m = this.m; if (!m) return void (await this.ctx.storage.deleteAll());
    const t = now();
    if (m.closedAt != null && t >= m.closedAt + (m.retentionMs ?? 0)) return void (await this.erase());
    if (t >= m.lastActiveAt + sec(this.env.TICKET_IDLE_SECONDS, 90 * 86400)) return void (await this.erase());
    if (m.clientId && t >= m.nextClientCheckAt) {
      const tomb = await clientTombstone(this.env, m.tenant, m.clientId);
      if (tomb !== null && m.createdAt <= tomb) return void (await this.erase());
      m.nextClientCheckAt = t + sec(this.env.CLIENT_CHECK_SECONDS, 3600);
    }
    await this.save();
  }
}
