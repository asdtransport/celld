// Drop-in client for platform agents (Bun/Node/Workers). Zero dependencies.
//
//   const mem = new AgentMem(process.env.AGENTMEM_URL!, process.env.AGENTMEM_KEY!);
//   const run = await mem.startRun({ agent: "helpdesk-resolver", ticketId: "CW-1234", clientId: "contoso" });
//   const device = await run.step("fetch_device", () => rmm.getDevice(...));   // runs once, even across crashes
//   await run.step("email_user", () => mail.send(...));                         // never sent twice
//   await run.finish({ fixed: true });

export class AgentMem {
  constructor(private base: string, private key: string) {}

  async call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const r = await fetch(this.base.replace(/\/$/, "") + path, {
      method, headers: { "content-type": "application/json", authorization: `Bearer ${this.key}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: (await r.json().catch(() => null)) as T };
  }

  context(ticket?: string, client?: string) {
    const q = new URLSearchParams({ ...(ticket ? { ticket } : {}), ...(client ? { client } : {}) });
    return this.call<{ prompt: string; ticket: any; client: any }>("GET", `/v1/context?${q}`).then(r => r.data);
  }
  note(ticketId: string, agent: string, body: unknown, clientId?: string) {
    return this.call("POST", `/v1/tickets/${ticketId}/entries`, { agent, clientId, entries: [{ type: "note", body }] });
  }
  learn(clientId: string, key: string, value: unknown, source: string) {
    return this.call("PUT", `/v1/clients/${clientId}/facts`, { facts: [{ key, value, source }] });
  }
  claim(ticketId: string, agent: string, ttlSec = 300) {
    return this.call<{ granted: boolean; token?: number; heldBy?: string }>("POST", `/v1/tickets/${ticketId}/claim`, { agent, ttlSec }).then(r => r.data);
  }

  async startRun(o: { agent: string; ticketId?: string; clientId?: string; goal?: string; worker?: string; heartbeatSec?: number; runId?: string }) {
    const worker = o.worker ?? `${o.agent}-${crypto.randomUUID().slice(0, 8)}`;
    const r = await this.call<{ runId: string; attempt: number; error?: string }>("POST", "/v1/runs", { ...o, worker, heartbeatSec: o.heartbeatSec ?? 30 });
    if (r.status !== 201) throw new Error(r.data?.error ?? `start failed ${r.status}`);
    return new Run(this, r.data.runId, worker, r.data.attempt, o.heartbeatSec ?? 30);
  }

  /** Pick up a stalled run (from GET /v1/dispatch) and continue it. Completed steps are skipped automatically. */
  async resumeRun(runId: string, worker = `resumer-${crypto.randomUUID().slice(0, 8)}`, heartbeatSec = 30) {
    const r = await this.call<{ attempt: number; error?: string }>("POST", `/v1/runs/${runId}/resume`, { worker });
    if (r.status !== 200) throw new Error(r.data?.error ?? `resume failed ${r.status}`);
    return new Run(this, runId, worker, r.data.attempt, heartbeatSec);
  }

  pullDispatch(agent?: string, max = 5) {
    return this.call<any[]>("GET", `/v1/dispatch?max=${max}${agent ? `&agent=${encodeURIComponent(agent)}` : ""}`).then(r => r.data ?? []);
  }
}

export class Run {
  private timer: ReturnType<typeof setInterval>;
  constructor(private mem: AgentMem, public runId: string, public worker: string, public attempt: number, heartbeatSec: number) {
    this.timer = setInterval(() => this.beat().catch(() => {}), Math.max(1, heartbeatSec / 2) * 1000);
  }
  private async beat() {
    const r = await this.mem.call("POST", `/v1/runs/${this.runId}/heartbeat`, { worker: this.worker, attempt: this.attempt });
    if (r.status === 409) { clearInterval(this.timer); throw new Error("fenced: another worker owns this run"); }
  }
  /** Exactly-once step: returns the cached output if any attempt already completed it. */
  async step<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const prior = await this.mem.call<{ done: boolean; output: T }>("GET", `/v1/runs/${this.runId}/steps/${encodeURIComponent(key)}`);
    if (prior.data?.done) return prior.data.output;
    await this.beat();   // fence check BEFORE the side effect: a superseded worker stops here, not after acting
    const output = await fn();
    const c = await this.mem.call<{ error?: string }>("PUT", `/v1/runs/${this.runId}/steps/${encodeURIComponent(key)}`, { worker: this.worker, attempt: this.attempt, output });
    if (c.status === 409) { clearInterval(this.timer); throw new Error(c.data?.error ?? "fenced"); }
    return output;
  }
  async finish(result: unknown, failed = false) {
    clearInterval(this.timer);
    return this.mem.call("POST", `/v1/runs/${this.runId}/finish`, { worker: this.worker, attempt: this.attempt, result, failed });
  }
}
