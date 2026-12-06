// linecheck — a one-page board for the factory line. GET / (HTML), /api/health, /api/stages, /api/gaps.
const STAGES = [
  { n: 1, stage: "Idea → spec", tool: "KnowIQ (MCP)", what: "Claude reads notes and decisions, writes the spec back as a proposal you approve", status: "done", proof: "Spec proposal 0mxba96k303v5-547e4419 pending approval in AI Workforce" },
  { n: 2, stage: "Scaffold", tool: "Claude + create-workiq", what: "New app on the house stack with tests, auth and health", status: "partial", proof: "Single-file Worker for this run; create-workiq path not exercised" },
  { n: 3, stage: "Build", tool: "Claude / agent runtime", what: "Code, tests, PR; long jobs as agent jobs (QueueForge → sandbox)", status: "partial", proof: "Built by Claude in chat; no agents configured in the runtime yet" },
  { n: 4, stage: "Ship", tool: "FleetIQ (MCP)", what: "fleet_create_app → source from GitHub → deploy → route", status: "done", proof: "Deployed from asdtransport/celld@factory/linecheck" },
  { n: 5, stage: "Publish", tool: "API portal", what: "Catalogue entry: keys, plans, packages, MCP tools", status: "gap", proof: "MCP can list and subscribe to products but cannot create one" },
  { n: 6, stage: "Operate", tool: "FleetIQ (MCP)", what: "Logs, restarts, scaling, backups, compliance evidence", status: "done", proof: "Logs, diagnose and compliance read through the MCP" },
  { n: 7, stage: "Sell", tool: "Portal + Desk", what: "Plans, customer keys, tickets, agents triaging", status: "gap", proof: "Depends on stage 5; Desk tools gated by KnowIQ subscription" },
];
const GAPS = [
  { n: 1, gap: "Prove the line end to end with one small app", status: "in progress" },
  { n: 2, gap: "GitHub org for the factory; repos need remotes; builder has no GitHub token", status: "open" },
  { n: 3, gap: "Real agent runs: no agents configured; one capped 1 USD job", status: "open" },
  { n: 4, gap: "Portal: new app → product + plan + package in one MCP call", status: "open" },
  { n: 5, gap: "Stopping safety for critical containers", status: "open" },
  { n: 6, gap: "Phase 2 tools: Desk, service desk, agent console in the connector", status: "open" },
  { n: 7, gap: "Re-adopt orders, pulse, rooms, worklog, status-board (running but not registered in FleetIQ)", status: "open" },
];

const json = (d, s = 200) => new Response(JSON.stringify(d, null, 2), { status: s, headers: { "content-type": "application/json; charset=utf-8" } });
export const shortVersion = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 7) : "dev");
export const resolveVersion = (env) => (typeof env.GIT_COMMIT_SHORT === "string" && env.GIT_COMMIT_SHORT.trim() ? env.GIT_COMMIT_SHORT.trim() : shortVersion(env.VERSION));
const esc =(s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function page(env) {
  const done = STAGES.filter((s) => s.status === "done").length;
  const rows = STAGES.map((s) => `<li class="st ${s.status}"><span class="num">${s.n}</span><div><h3>${esc(s.stage)} <em>${esc(s.tool)}</em></h3><p>${esc(s.what)}</p><small>${esc(s.proof)}</small></div><b class="pill">${s.status}</b></li>`).join("");
  const gaps = GAPS.map((g) => `<li><span>${g.n}</span>${esc(g.gap)}<b class="pill ${g.status === "open" ? "gap" : "partial"}">${g.status}</b></li>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>linecheck · factory line</title><style>
:root{--navy:#1f4e5f;--teal:#2e7d8a;--bg:#f6f8f9;--line:#dbe6ea;--ink:#12303a;--muted:#6a8894;--ok:#2f8f5b;--warn:#c48a1a;--bad:#b4473c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{background:linear-gradient(120deg,var(--navy),#163a47);color:#fff;padding:28px 32px}header h1{margin:0;font-size:26px}header p{margin:4px 0 0;color:#bfdde4}
main{max-width:960px;margin:0 auto;padding:24px 20px 48px}.meter{height:8px;background:#ffffff33;border-radius:4px;margin-top:14px;max-width:420px}.meter i{display:block;height:100%;border-radius:4px;background:#6fd0dc;width:${Math.round((done / STAGES.length) * 100)}%}
ol{list-style:none;padding:0;margin:0}.st{display:grid;grid-template-columns:40px 1fr auto;gap:14px;align-items:start;background:#fff;border:1px solid var(--line);border-left:4px solid var(--line);border-radius:10px;padding:14px 16px;margin-bottom:10px}
.st.done{border-left-color:var(--ok)}.st.partial{border-left-color:var(--warn)}.st.gap{border-left-color:var(--bad)}
.num{width:30px;height:30px;border-radius:50%;background:var(--navy);color:#fff;display:grid;place-items:center;font-weight:700}
h3{margin:0;font-size:16px}h3 em{font-style:normal;font-weight:500;color:var(--teal);font-size:13px;margin-left:6px}p{margin:2px 0}small{color:var(--muted)}
.pill{font-size:12px;text-transform:uppercase;letter-spacing:.04em;padding:3px 9px;border-radius:99px;background:#eef3f5;color:var(--muted);white-space:nowrap}
.done .pill{background:#e3f3ea;color:var(--ok)}.partial .pill,.pill.partial{background:#fbf0d9;color:var(--warn)}.gap .pill,.pill.gap{background:#f7e3e0;color:var(--bad)}
h2{font-size:18px;color:var(--navy);margin:28px 0 10px}.gaps li{display:flex;gap:12px;align-items:center;background:#fff;border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin-bottom:6px}.gaps li span{font-weight:700;color:var(--teal);width:18px}.gaps li .pill{margin-left:auto}
footer{color:var(--muted);font-size:13px;margin-top:24px}code{background:#eef3f5;padding:1px 5px;border-radius:4px}
</style></head><body><header><h1>Factory line</h1><p>spec in KnowIQ → build with Claude → deploy with FleetIQ → publish in the portal → customers subscribe → feedback back into KnowIQ</p><div class="meter"><i></i></div><p>${done} of ${STAGES.length} stages proven by this app's own run</p></header>
<main><ol>${rows}</ol><h2>Gaps to close, in order</h2><ol class="gaps">${gaps}</ol>
<footer><p id="version-status">linecheck · version ${esc(resolveVersion(env))}</p>linecheck v${esc(env.VERSION || "0.1.0")} on ${esc(env.RUNTIME || "workers")} · JSON at <code>/api/stages</code> and <code>/api/gaps</code> · health at <code>/api/health</code></footer></main></body></html>`;
}

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    if (pathname === "/api/health") return json({ ok: true, app: "linecheck", version: env.VERSION || "0.1.0", runtime: env.RUNTIME || "workers" });
    if (pathname === "/api/version") return new Response(JSON.stringify({ app: "linecheck", version: resolveVersion(env) }), { status: 200, headers: { "content-type": "application/json" } });
    if (pathname === "/api/stages") return json(STAGES);
    if (pathname === "/api/gaps") return json(GAPS);
    if (pathname === "/" || pathname === "/index.html") return new Response(page(env), { headers: { "content-type": "text/html; charset=utf-8" } });
    return json({ error: "not found" }, 404);
  },
};
