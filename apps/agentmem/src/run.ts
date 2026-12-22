// AgentRun — one DO per agent run. This is the "durable agent" piece:
//
//  - Checkpointed steps: an agent commits each step's output; re-running a
//    completed step returns the cached output, so a resumed run never repeats
//    side effects (sending the email twice, creating the CW ticket twice).
//  - Heartbeat watchdog on the DO's own alarm: if the worker goes silent, the
//    run marks itself stalled and dispatches a resume (inbox + optional webhook).
//    No cron, no supervisor process scanning runs.
//  - Fencing: resume bumps the attempt number. A zombie worker from the old
//    attempt that wakes up later gets 409 on every write.
//  - Self-cleanup: finished/failed runs delete themselves after their retention.

import { DurableObject } from "cloudflare:workers";
import { type Env, sec, now, names } from "./env";

type Status = "running" | "stalled" | "finished" | "failed";
type Meta = {
  tenant: string; runId: string; agent: string; goal: string | null;
  ticketId: string | null; clientId: string | null;
  status: Status; attempt: number; worker: string;
  heartbeatMs: number; lastBeatAt: number; createdAt: number;
  dispatches: number; resumeUrl: string | null;
  finishedAt?: number; retentionMs: number; result?: unknown; error?: string;
};

export type RunSpec = {
  agent: string; worker: string; goal?: string; ticketId?: string; clientId?: string;
  heartbeatSec?: number; retentionSec?: number; resumeUrl?: string;
};

export class AgentRun extends DurableObject<Env> {
  private sql: SqlStorage;
  private m: Meta | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => { this.schema(); this.m = (await ctx.storage.get<Meta>("meta")) ?? null; });
  }
  private schema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS steps (k TEXT PRIMARY KEY, output TEXT, attempt INTEGER, worker TEXT, at INTEGER, ord INTEGER);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, body TEXT, at INTEGER);`);
  }
  private ev(kind: string, body: unknown) { this.sql.exec(`INSERT INTO events (kind, body, at) VALUES (?, ?, ?)`, kind, JSON.stringify(body), now()); }
  private async save() {
    const m = this.m!;
    await this.ctx.storage.put("meta", m);
    if (m.status === "running") await this.ctx.storage.setAlarm(m.lastBeatAt + m.heartbeatMs * 2);
    else if (m.status === "stalled") await this.ctx.storage.setAlarm(now() + Math.max(m.heartbeatMs * 2, 10_000) * 2 ** (m.dispatches - 1));
    else await this.ctx.storage.setAlarm((m.finishedAt ?? now()) + m.retentionMs);
  }
  private fence(worker: string, attempt: number) {
    const m = this.m;
    if (!m) return { ok: false as const, status: 404, error: "run not found" };
    if (m.status === "finished" || m.status === "failed") return { ok: false as const, status: 409, error: `run ${m.status}` };
    if (attempt !== m.attempt || worker !== m.worker)
      return { ok: false as const, status: 409, error: `fenced: run is on attempt ${m.attempt} (${m.worker}); you are attempt ${attempt} (${worker})` };
    return null;
  }

  // ---------------- RPC ----------------

  async start(tenant: string, runId: string, s: RunSpec) {
    if (this.m) return { ok: false as const, status: 409, error: "run exists" };
    const t = now();
    this.m = {
      tenant, runId, agent: s.agent, goal: s.goal ?? null, ticketId: s.ticketId ?? null, clientId: s.clientId ?? null,
      status: "running", attempt: 1, worker: s.worker, heartbeatMs: Math.min(Math.max(s.heartbeatSec ?? 30, 2), 3600) * 1000,
      lastBeatAt: t, createdAt: t, dispatches: 0, resumeUrl: s.resumeUrl ?? null,
      retentionMs: Math.min(Math.max(s.retentionSec ?? 7 * 86400, 5), 400 * 86400) * 1000,
    };
    this.ev("start", { worker: s.worker, attempt: 1 });
    await this.save();
    return { ok: true as const, attempt: 1 };
  }

  async beat(worker: string, attempt: number) {
    const f = this.fence(worker, attempt); if (f) return f;
    this.m!.lastBeatAt = now(); await this.save();
    return { ok: true as const, nextBeatBy: this.m!.lastBeatAt + this.m!.heartbeatMs * 2 };
  }

  /** Has this step already been done (by any attempt)? */
  async getStep(key: string) {
    const r = this.sql.exec<{ output: string; attempt: number; worker: string; at: number }>(`SELECT output, attempt, worker, at FROM steps WHERE k = ?`, key).toArray()[0];
    return r ? { done: true, output: JSON.parse(r.output), attempt: r.attempt, worker: r.worker, at: r.at } : { done: false };
  }

  /** Commit a step's output. First commit wins; a duplicate returns the original. */
  async commitStep(worker: string, attempt: number, key: string, output: unknown) {
    const f = this.fence(worker, attempt); if (f) return f;
    const prior = await this.getStep(key);
    if (prior.done) return { ok: true as const, duplicate: true, output: (prior as any).output };
    const ord = this.sql.exec<{ n: number }>(`SELECT COUNT(*) n FROM steps`).one().n + 1;
    this.sql.exec(`INSERT INTO steps (k, output, attempt, worker, at, ord) VALUES (?, ?, ?, ?, ?, ?)`, key, JSON.stringify(output ?? null), attempt, worker, now(), ord);
    this.m!.lastBeatAt = now(); await this.save();
    return { ok: true as const, duplicate: false, ord };
  }

  /** A new worker takes over a stalled (or heartbeat-expired) run. Returns the checkpoint. */
  async resume(worker: string) {
    const m = this.m; if (!m) return { ok: false as const, status: 404, error: "run not found" };
    const expired = m.status === "running" && now() > m.lastBeatAt + m.heartbeatMs * 2;
    if (m.status !== "stalled" && !expired) return { ok: false as const, status: 409, error: `run is ${m.status} on ${m.worker}` };
    m.attempt += 1; m.worker = worker; m.status = "running"; m.lastBeatAt = now();
    this.ev("resume", { worker, attempt: m.attempt });
    await this.save();
    return { ok: true as const, attempt: m.attempt, completed: this.completed() };
  }

  async finish(worker: string, attempt: number, result: unknown, failed = false) {
    const f = this.fence(worker, attempt); if (f) return f;
    const m = this.m!;
    m.status = failed ? "failed" : "finished"; m.finishedAt = now(); m.result = result;
    this.ev(m.status, { worker, attempt });
    await this.save();
    if (m.ticketId) {
      const t = this.env.TICKET.getByName(names.ticket(m.tenant, m.ticketId));
      await t.append(m.tenant, m.ticketId, m.agent, [{ type: "run", body: { runId: m.runId, status: m.status, attempt: m.attempt, steps: this.completed().length, result } }]).catch(() => {});
    }
    return { ok: true as const, deletesAt: m.finishedAt + m.retentionMs };
  }

  private completed() {
    return this.sql.exec<{ k: string; output: string; attempt: number; worker: string; ord: number }>(`SELECT k, output, attempt, worker, ord FROM steps ORDER BY ord`)
      .toArray().map(r => ({ key: r.k, output: JSON.parse(r.output), attempt: r.attempt, worker: r.worker }));
  }

  async read() {
    if (!this.m) return null;
    const events = this.sql.exec<{ kind: string; body: string; at: number }>(`SELECT kind, body, at FROM events ORDER BY id`).toArray().map(e => ({ ...e, body: JSON.parse(e.body) }));
    const m = this.m;
    return { ...m, steps: this.completed(), events,
      deletesAt: m.finishedAt != null ? m.finishedAt + m.retentionMs : null,
      watchdogAt: m.status === "running" ? m.lastBeatAt + m.heartbeatMs * 2 : null };
  }

  async alarm() {
    const m = this.m; if (!m) return void (await this.ctx.storage.deleteAll());
    const t = now();
    if (m.status === "finished" || m.status === "failed") {
      if (t >= (m.finishedAt ?? 0) + m.retentionMs) { await this.ctx.storage.deleteAll(); this.m = null; this.schema(); }
      return;
    }
    if (m.status === "running" && t < m.lastBeatAt + m.heartbeatMs * 2) return void (await this.save());

    // silent worker → stalled → dispatch a resume (bounded, with backoff)
    if (m.dispatches >= Number(this.env.MAX_DISPATCHES || 3)) {
      m.status = "failed"; m.finishedAt = t; m.error = `no worker resumed after ${m.dispatches} dispatches`;
      this.ev("failed", { reason: m.error }); return void (await this.save());
    }
    m.status = "stalled"; m.dispatches += 1;
    const notice = { runId: m.runId, agent: m.agent, ticketId: m.ticketId, clientId: m.clientId, attempt: m.attempt,
      lastWorker: m.worker, completedSteps: this.completed().length, dispatch: m.dispatches, at: t };
    this.ev("stalled", notice);
    await this.save();
    await this.env.INBOX.getByName(names.inbox(m.tenant)).push(notice);
    if (m.resumeUrl) await fetch(m.resumeUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(notice) }).catch(() => {});
  }
}
