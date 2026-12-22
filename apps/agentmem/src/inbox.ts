// DispatchInbox — one per tenant. Stalled runs post a resume notice here; any
// idle agent worker can pull one and resume the run. Low volume by design (only
// failures land here), so a single object per tenant is fine.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

type Notice = Record<string, unknown> & { runId: string; at: number };

export class DispatchInbox extends DurableObject<Env> {
  async push(n: Notice) {
    const q = (await this.ctx.storage.get<Notice[]>("q")) ?? [];
    if (!q.some(x => x.runId === n.runId && x.dispatch === n.dispatch)) q.push(n);
    await this.ctx.storage.put("q", q.slice(-500));
  }
  /** Pull up to `max` notices (at-least-once: a pulled run that isn't resumed is re-dispatched by its own watchdog). */
  async pull(max = 10, agent?: string) {
    const q = (await this.ctx.storage.get<Notice[]>("q")) ?? [];
    const take: Notice[] = [], keep: Notice[] = [];
    for (const n of q) (take.length < max && (!agent || n.agent === agent) ? take : keep).push(n);
    await this.ctx.storage.put("q", keep);
    return take;
  }
  async peek() { return (await this.ctx.storage.get<Notice[]>("q")) ?? []; }
}
