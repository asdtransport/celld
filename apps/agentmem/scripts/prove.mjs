// Proof: a simulated helpdesk crew (triage, enrich, resolver) against agentmem.
//   node scripts/prove.mjs <baseUrl> <am_key>
// Every claim below is an assertion against the live service; nothing is mocked
// except the "side effects" (counted locally to prove exactly-once).

const [BASE, KEY] = [process.argv[2] ?? "http://127.0.0.1:8788", process.argv[3]];
const RUN = Date.now().toString(36);               // unique ids per proof run
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const results = [];
const ok = (cond, label, extra = "") => { (cond ? pass++ : fail++); results.push({ ok: !!cond, label, extra }); console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`); };

async function api(method, path, body, key = KEY) {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
}
async function until(fn, timeoutMs, every = 1500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(every); }
  return null;
}

const client = `contoso-${RUN}`, t1 = `CW-${RUN}-1001`, t2 = `CW-${RUN}-1002`, t3 = `CW-${RUN}-1003`;
const t0 = Date.now();

// 1. auth + tenancy
{ const a = await api("GET", `/v1/tickets/${t1}`, null, null), b = await api("GET", `/v1/tickets/${t1}`, null, "am_bogus");
  ok(a.s === 401, "no key → 401", `(${a.s})`); ok(b.s === 401, "bad key → 401", `(${b.s} ${JSON.stringify(b.j)})`); }

// 2. client memory (shared across every ticket for this client)
await api("PUT", `/v1/clients/${client}/facts`, { facts: [
  { key: "m365_tenant", value: "contoso.onmicrosoft.com", source: "onboarding" },
  { key: "vip_users", value: ["ceo@contoso.com"], source: "onboarding" },
  { key: "patch_window", value: "Sun 02:00-04:00 ET", source: "agreement" }] });
const cm = await api("GET", `/v1/clients/${client}`);
ok(cm.j?.facts?.length === 3, "client memory stores facts", `(${cm.j?.facts?.length})`);

// 3. lease: triage owns the ticket; enrich can add notes but can't change status
const lt = await api("POST", `/v1/tickets/${t1}/claim`, { agent: "triage", ttlSec: 5, clientId: client });
ok(lt.j?.granted && lt.j.token === 1, "triage claims ticket lease", `token=${lt.j?.token}`);
await api("POST", `/v1/tickets/${t1}/entries`, { agent: "triage", title: "Outlook crashing for CEO", clientId: client, leaseToken: lt.j.token,
  entries: [{ type: "status", body: "triaged" }, { type: "fact", body: { key: "priority", value: "P1" } }, { type: "note", body: "VIP user, Outlook crash on launch" }] });
const deny = await api("POST", `/v1/tickets/${t1}/claim`, { agent: "enrich", ttlSec: 30 });
ok(deny.s === 423 && deny.j?.heldBy === "triage", "enrich denied while triage holds lease");
const noStatus = await api("POST", `/v1/tickets/${t1}/entries`, { agent: "enrich", entries: [{ type: "status", body: "in-progress" }] });
ok(noStatus.s === 423, "status change without lease → 423");

// 4. concurrency: 5 agents × 10 writes at once → nothing lost, one total order
const before = (await api("GET", `/v1/tickets/${t1}`)).j?.entries ?? 0;
const writers = ["enrich", "kb-search", "device-check", "sentinel", "notifier"];
const burst = await Promise.all(writers.flatMap(a => Array.from({ length: 10 }, (_, i) =>
  api("POST", `/v1/tickets/${t1}/entries`, { agent: a, entries: [{ type: "note", body: `${a} note ${i}` }] }))));
const seqs = burst.map(b => b.j?.seq).filter(Boolean).sort((a, b) => a - b);
const contiguous = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);
const tk = await api("GET", `/v1/tickets/${t1}?limit=200`);
const acked = burst.filter(b => b.s === 200).length, refused = burst.filter(b => b.s === 429).length;
ok(acked + refused === 50 && seqs.length === acked && contiguous && tk.j?.entries === before + acked,
  "50 concurrent agent writes: every ack persisted in one order, overflow refused loudly (429), none lost",
  `(acked=${acked}, 429=${refused}, stored=${tk.j?.entries - before})`);

// 5. lease expiry + fencing: triage goes quiet, enrich takes over, triage's stale token is rejected
await sleep(5500);
const take = await api("POST", `/v1/tickets/${t1}/claim`, { agent: "enrich", ttlSec: 60 });
ok(take.j?.granted && take.j.token === 2, "expired lease taken over by enrich", `token=${take.j?.token}`);
const stale = await api("POST", `/v1/tickets/${t1}/entries`, { agent: "triage", leaseToken: 1, entries: [{ type: "status", body: "closed-by-mistake" }] });
ok(stale.s === 423, "triage's stale lease token fenced off");

// 6. memory written while working ticket 1 is available to ticket 2
await api("PUT", `/v1/clients/${client}/facts`, { facts: [{ key: "known_issue", value: "Outlook 2408 crash → repair Office", source: `ticket:${t1}` }] });
await api("POST", `/v1/tickets/${t2}/entries`, { agent: "triage", clientId: client, title: "Outlook won't open", entries: [{ type: "note", body: "new user report" }] });
const ctx = await api("GET", `/v1/context?ticket=${t2}`);
ok(ctx.j?.prompt?.includes("known_issue") && ctx.j?.prompt?.includes("patch_window"), "ticket 2 context includes what agents learned on ticket 1");

// 7. durable run: worker A crashes mid-run, watchdog dispatches, worker B resumes with no repeated side effects
const sideEffects = {};
const act = (k) => { sideEffects[k] = (sideEffects[k] ?? 0) + 1; return { did: k, at: Date.now() }; };
const plan = ["fetch_device", "check_patch_level", "create_cw_child_ticket", "email_user"];
const runId = `run-${RUN}-a`;
const st = await api("POST", "/v1/runs", { runId, agent: "resolver", worker: "worker-A", goal: "fix Outlook", ticketId: t1, clientId: client, heartbeatSec: 2, retentionSec: 10 });
ok(st.s === 201, "run started on worker-A");
for (const k of plan.slice(0, 2)) await api("PUT", `/v1/runs/${runId}/steps/${k}`, { worker: "worker-A", attempt: 1, output: act(k) });
// worker-A dies here: no heartbeat, no more steps
const stalled = await until(async () => (await api("GET", `/v1/runs/${runId}`)).j?.status === "stalled", 30000);
ok(stalled, "watchdog alarm marked the silent run stalled (no cron)", `(${Math.round((Date.now() - t0) / 1000)}s in)`);
const notices = await api("GET", "/v1/dispatch?agent=resolver");
const mine = notices.j?.find(n => n.runId === runId);
ok(mine && mine.completedSteps === 2, "resume notice dispatched to inbox", `completedSteps=${mine?.completedSteps}`);
const rs = await api("POST", `/v1/runs/${runId}/resume`, { worker: "worker-B" });
ok(rs.j?.attempt === 2 && rs.j?.completed?.length === 2, "worker-B resumed from checkpoint (attempt 2)");
for (const k of plan) {
  const s = await api("GET", `/v1/runs/${runId}/steps/${k}`);
  if (s.j?.done) continue;                                   // already done by worker-A: skip
  await api("PUT", `/v1/runs/${runId}/steps/${k}`, { worker: "worker-B", attempt: 2, output: act(k) });
}
ok(plan.every(k => sideEffects[k] === 1), "every side effect happened exactly once across the crash", JSON.stringify(sideEffects));
const zombie = await api("PUT", `/v1/runs/${runId}/steps/extra_step`, { worker: "worker-A", attempt: 1, output: "zombie" });
ok(zombie.s === 409, "zombie worker-A waking up later is fenced (409)");
const fin = await api("POST", `/v1/runs/${runId}/finish`, { worker: "worker-B", attempt: 2, result: { fixed: true } });
const tAfter = await api("GET", `/v1/tickets/${t1}?limit=5`);
ok(fin.s === 200 && tAfter.j?.timeline?.some(e => e.type === "run" && e.body?.runId === runId), "finished run reported itself onto the ticket timeline");

// 8. blast radius: a runaway agent hammers ticket 3; ticket 2 unaffected
const hot = await Promise.all(Array.from({ length: 80 }, () => api("POST", `/v1/tickets/${t3}/entries`, { agent: "runaway", entries: [{ type: "note", body: "x" }] })));
const calm = await api("POST", `/v1/tickets/${t2}/entries`, { agent: "triage", entries: [{ type: "note", body: "still fine" }] });
ok(hot.some(h => h.s === 429) && calm.s === 200, "runaway agent throttled on its own ticket only", `(${hot.filter(h => h.s === 429).length}/80 rejected)`);

// 9. self-cleanup: closed ticket + finished run delete themselves; offboarding a client reaps its tickets
await api("POST", `/v1/tickets/${t3}/close`, { agent: "resolver", resolution: "spam", retentionSec: 5 });
const t3gone = await until(async () => (await api("GET", `/v1/tickets/${t3}`)).s === 404, 30000);
ok(t3gone, "closed ticket deleted itself after its 5s retention");
const runGone = await until(async () => (await api("GET", `/v1/runs/${runId}`)).s === 404, 30000);
ok(runGone, "finished run deleted itself after its 10s retention");
const off = await api("DELETE", `/v1/clients/${client}`);
const reaped = await until(async () => (await api("GET", `/v1/tickets/${t1}`)).s === 404 && (await api("GET", `/v1/tickets/${t2}`)).s === 404, 150000, 3000);
ok(off.s === 200 && reaped, "client offboard = one write; its tickets reaped themselves via alarms", `(${Math.round((Date.now() - t0) / 1000)}s in)`);

// 10. a run nobody resumes gives up on its own after bounded re-dispatches
const orphan = `run-${RUN}-orphan`;
await api("POST", "/v1/runs", { runId: orphan, agent: "orphan-agent", worker: "worker-X", heartbeatSec: 2, retentionSec: 60 });
const failed = await until(async () => (await api("GET", `/v1/runs/${orphan}`)).j?.status === "failed", 120000, 3000);
const orphanRun = (await api("GET", `/v1/runs/${orphan}`)).j;
ok(failed && orphanRun?.dispatches === 3, "unresumed run re-dispatched 3× then marked itself failed", `(${orphanRun?.error ?? ""})`);
await api("GET", "/v1/dispatch?agent=orphan-agent&max=50");

console.log(`\n${pass} passed, ${fail} failed  (${Math.round((Date.now() - t0) / 1000)}s)`);
await import("node:fs").then(fs => fs.writeFileSync(process.env.PROOF_OUT ?? "/tmp/proof.json", JSON.stringify({ base: BASE, at: new Date().toISOString(), pass, fail, results }, null, 2)));
process.exit(fail ? 1 : 0);
