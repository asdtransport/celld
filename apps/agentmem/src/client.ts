// ClientMemory — one DO per client. Long-lived facts every agent working any
// ticket for that client should know (environment, contacts, known issues,
// preferences). Strongly consistent; self-deletes after long inactivity.

import { DurableObject } from "cloudflare:workers";
import { type Env, sec, now } from "./env";

type Meta = { tenant: string; clientId: string; createdAt: number; lastActiveAt: number };
export type Fact = { key: string; value: unknown; source?: string };

export class ClientMemory extends DurableObject<Env> {
  private sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }
  private schema() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS facts (k TEXT PRIMARY KEY, v TEXT NOT NULL, source TEXT, updated_at INTEGER NOT NULL)`);
  }
  private async meta() { return this.ctx.storage.get<Meta>("meta"); }

  async upsertFacts(tenant: string, clientId: string, facts: Fact[]) {
    const m = (await this.meta()) ?? { tenant, clientId, createdAt: now(), lastActiveAt: now() };
    m.lastActiveAt = now();
    this.ctx.storage.transactionSync(() => {
      for (const f of facts)
        this.sql.exec(`INSERT INTO facts (k, v, source, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(k) DO UPDATE SET v=excluded.v, source=excluded.source, updated_at=excluded.updated_at`,
          f.key, JSON.stringify(f.value), f.source ?? null, now());
    });
    await this.ctx.storage.put("meta", m);
    await this.ctx.storage.setAlarm(m.lastActiveAt + sec(this.env.CLIENT_IDLE_SECONDS, 365 * 86400));
    return { ok: true, count: facts.length };
  }

  async read() {
    const m = await this.meta();
    if (!m) return null;
    const facts = this.sql.exec<{ k: string; v: string; source: string | null; updated_at: number }>(`SELECT * FROM facts ORDER BY k`)
      .toArray().map(r => ({ key: r.k, value: JSON.parse(r.v), source: r.source, updatedAt: r.updated_at }));
    return { ...m, expiresAt: m.lastActiveAt + sec(this.env.CLIENT_IDLE_SECONDS, 365 * 86400), facts };
  }

  async erase() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema();
    return { erased: true };
  }

  async alarm() {
    const m = await this.meta();
    if (!m || now() >= m.lastActiveAt + sec(this.env.CLIENT_IDLE_SECONDS, 365 * 86400)) return void (await this.erase());
    await this.ctx.storage.setAlarm(m.lastActiveAt + sec(this.env.CLIENT_IDLE_SECONDS, 365 * 86400));
  }
}
