import { afterEach, beforeEach, expect, test } from "bun:test";
import { OPS, mcpTools } from "./api/catalog";
import { buildApp } from "./app";
import { controls, type AppPosture } from "./compliance/controls";
import { config } from "./config";
import * as repo from "./lib/repo";
import { mintToken } from "./lib/tokens";
import { DeployError } from "./services/deploy";
import { commentMarker, ensureWebhook, upsertPrComment } from "./services/github";
import { type PreviewDeploy, setPreviewDeps } from "./services/previews";
import { freshDb } from "./test/setup";

// ---- A fake GitHub: records every call, keeps PR comments in memory ----
type Call = { method: string; path: string; body: any; auth: string | null };
let calls: Call[] = [];
let comments: { id: number; body: string }[] = [];
let pulls: Record<number, any> = {};
let nextId = 100;
const realFetch = globalThis.fetch;
function fakeGithub() {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/repos\/acme\/shop/, "");
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path: path + url.search, body, auth: (init.headers as any)?.authorization ?? null });
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/issues\/(\d+)\/comments$/.exec(path))) return json(comments);
    if (method === "POST" && /^\/issues\/\d+\/comments$/.test(path)) { const c = { id: ++nextId, body: body.body }; comments.push(c); return json(c, 201); }
    if (method === "PATCH" && (m = /^\/issues\/comments\/(\d+)$/.exec(path))) {
      const c = comments.find((x) => x.id === Number(m![1])); if (!c) return json({ message: "Not Found" }, 404);
      c.body = body.body; return json(c);
    }
    if (method === "GET" && (m = /^\/pulls\/(\d+)$/.exec(path))) return pulls[Number(m[1])] ? json(pulls[Number(m[1])]) : json({ message: "Not Found" }, 404);
    if (method === "GET" && path === "/hooks") return json([]);
    if (method === "POST" && path === "/hooks") return json({ id: 9 }, 201);
    if (method === "POST" && path.startsWith("/statuses/")) return json({});
    return json({ message: `unexpected ${method} ${path}` }, 500);
  }) as typeof fetch;
}

// ---- Fake side effects: no Docker, no LB, no builder ----
let deploys: { app: string; sha: string; o: PreviewDeploy }[] = [];
let scales: [string, number][] = [];
let busy = false;
const SHA1 = "a".repeat(40), SHA2 = "b".repeat(40), SHA3 = "c".repeat(40);

beforeEach(() => {
  freshDb(); calls = []; comments = []; pulls = {}; deploys = []; scales = []; busy = false;
  config.authMode = "edge"; config.publicUrl = "https://console.example.com"; config.appDomain = "example.com"; config.previewDomain = "dataassit.com";
  config.githubApi = "https://api.github.test"; config.githubToken = "";
  fakeGithub();
  setPreviewDeps({
    deploy: async (app, _src, sha, o) => {
      if (busy) throw new DeployError(`a deployment for ${app.name} is already running`, 409);
      deploys.push({ app: app.name, sha, o }); busy = true;
      return { id: `dep_${deploys.length}` };
    },
    scale: async (app, n) => { scales.push([app.name, n]); },
    syncLb: async () => ({}),
  });
  repo.createApp({ name: "shop", prefix: "shop", description: null, managed: 1, desiredNodes: 2, nodeImage: null, healthPath: "/api/health", createdBy: "t" });
  repo.putSource({ app: "shop", repo: "acme/shop", ref: "main", path: "web", token: "ghp_test", autoDeploy: 0, checks: 1, webhookSecret: "s3cret", previews: 1, previewNodes: 2 });
});
afterEach(() => { globalThis.fetch = realFetch; setPreviewDeps(null); });

const finish = async (i: number, ok = true) => { busy = false; deploys[i]!.o.onDone(ok, `dep_${i + 1}`); await Bun.sleep(5); };

async function sign(body: string, secret = "s3cret") {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `sha256=${Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))).toString("hex")}`;
}
const prPayload = (action: string, n: number, sha: string, extra: { fork?: string; merged?: boolean } = {}) => ({
  action, number: n, sender: { login: "dev" },
  pull_request: { number: n, title: `Feature ${n}`, merged: !!extra.merged, user: { login: "dev" },
    head: { sha, ref: `feature-${n}`, repo: { full_name: extra.fork ?? "acme/shop" } }, base: { ref: "main", repo: { full_name: "acme/shop" } } },
  repository: { full_name: "acme/shop" },
});
async function hook(app: ReturnType<typeof buildApp>, payload: unknown, event = "pull_request", secret = "s3cret") {
  const body = JSON.stringify(payload);
  const r = await app.request("/hooks/github/shop", { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": await sign(body, secret) }, body });
  return { status: r.status, body: (await r.json()) as any };
}

test("opened: creates <app>-pr-<n> with its route, builds the head commit, posts one comment", async () => {
  const app = buildApp();
  const r = await hook(app, prPayload("opened", 7, SHA1));
  expect(r.status).toBe(202);
  expect(r.body).toMatchObject({ ok: true, action: "opened", preview: "shop-pr-7", url: "https://shop-pr-7.dataassit.com", created: true, deployment: "dep_1" });
  expect(repo.getApp("shop-pr-7")).toMatchObject({ description: "Preview of shop (PR #7)", managed: 1, desiredNodes: 2, healthPath: "/api/health" });
  expect(repo.listRoutes().find((x) => x.app === "shop-pr-7")?.host).toBe("shop-pr-7.dataassit.com");
  expect(scales).toEqual([["shop-pr-7", 2]]);
  expect(deploys.map((d) => [d.app, d.sha, d.o.headRef])).toEqual([["shop-pr-7", SHA1, "feature-7"]]);
  expect(comments.length).toBe(1);
  expect(comments[0]!.body).toContain(commentMarker("shop-pr-7"));
  expect(comments[0]!.body).toContain("https://shop-pr-7.dataassit.com");
  expect(comments[0]!.body).toContain("Building");
  expect(comments[0]!.body).toContain("`aaaaaaa`");
  expect(calls.every((c) => c.auth === "Bearer ghp_test")).toBe(true);
  expect(repo.getPrPreview("shop-pr-7")).toMatchObject({ pr: 7, status: "building", commentId: comments[0]!.id, deployment: "dep_1" });
  // The build finishes: same comment, now Ready.
  await finish(0);
  expect(repo.getPrPreview("shop-pr-7")!.status).toBe("ready");
  expect(comments.length).toBe(1);
  expect(comments[0]!.body).toContain("Ready");
  expect(calls.filter((c) => c.method === "POST" && c.path.includes("/comments")).length).toBe(1);
});

test("synchronize: rebuilds the new head and updates the same comment; a push mid-build queues", async () => {
  const app = buildApp();
  await hook(app, prPayload("opened", 7, SHA1));
  await finish(0);
  const s = await hook(app, prPayload("synchronize", 7, SHA2));
  expect(s.status).toBe(202);
  expect(s.body.created).toBe(false);
  expect(deploys[1]!.sha).toBe(SHA2);
  expect(comments.length).toBe(1);
  expect(comments[0]!.body).toContain("`bbbbbbb`");
  // Another push while that build runs: queued, built when the running one ends.
  const q = await hook(app, prPayload("synchronize", 7, SHA3));
  expect(q.body.queued).toBe(true);
  expect(deploys.length).toBe(2);
  await finish(1);
  expect(deploys.length).toBe(3);
  expect(deploys[2]!.sha).toBe(SHA3);
  expect(repo.getPrPreview("shop-pr-7")!.status).toBe("building");
  await finish(2, false);
  expect(repo.getPrPreview("shop-pr-7")!.status).toBe("failed");
  expect(comments[0]!.body).toContain("Failed");
  expect(comments.length).toBe(1);
  expect(scales.length).toBe(1); // nodes started once, not per push
});

test("closed (merged): removes route, nodes and app, and updates the comment; reopened reuses it", async () => {
  const app = buildApp();
  await hook(app, prPayload("opened", 7, SHA1));
  await finish(0);
  const id = comments[0]!.id;
  const c = await hook(app, prPayload("closed", 7, SHA1, { merged: true }));
  expect(c.status).toBe(200);
  expect(c.body).toMatchObject({ preview: "shop-pr-7", removed: true });
  expect(repo.getApp("shop-pr-7")).toBeUndefined();
  expect(repo.listRoutes().some((x) => x.app === "shop-pr-7")).toBe(false);
  expect(scales).toContainEqual(["shop-pr-7", 0]);
  expect(repo.getPrPreview("shop-pr-7")!.status).toBe("closed");
  expect(comments.length).toBe(1);
  expect(comments[0]!.body).toContain("Removed (PR merged)");
  expect(repo.listAudit().some((a) => a.action === "app.remove" && a.target === "shop-pr-7")).toBe(true);
  // A late build result for a closed preview changes nothing.
  await finish(0);
  expect(repo.getPrPreview("shop-pr-7")!.status).toBe("closed");
  // Closing again is harmless.
  expect((await hook(app, prPayload("closed", 7, SHA1))).body.removed).toBe(false);
  // Reopen: back again, same comment.
  const o = await hook(app, prPayload("reopened", 7, SHA2));
  expect(o.status).toBe(202);
  expect(repo.getApp("shop-pr-7")).toBeTruthy();
  expect(comments.length).toBe(1);
  expect(comments[0]!.id).toBe(id);
  expect(comments[0]!.body).toContain("Building");
});

test("closed without merge says so", async () => {
  const app = buildApp();
  await hook(app, prPayload("opened", 3, SHA1));
  await hook(app, prPayload("closed", 3, SHA1));
  expect(comments[0]!.body).toContain("Removed (PR closed)");
});

test("forks are refused unless previewForks is on", async () => {
  const app = buildApp();
  const r = await hook(app, prPayload("opened", 8, SHA1, { fork: "mallory/shop" }));
  expect(r.status).toBe(200);
  expect(r.body.ignored).toContain("fork");
  expect(repo.getApp("shop-pr-8")).toBeUndefined();
  expect(deploys.length).toBe(0);
  expect(comments.length).toBe(0);
  expect(repo.listAudit()[0]).toMatchObject({ action: "preview.refuse", outcome: "denied", target: "shop-pr-8" });
  repo.putSource({ ...repo.getSource("shop")!, previewForks: 1 });
  const ok = await hook(app, prPayload("opened", 8, SHA1, { fork: "mallory/shop" }));
  expect(ok.status).toBe(202);
  expect(deploys.length).toBe(1);
});

test("ignored: previews off, other actions, other repos, bad payloads", async () => {
  const app = buildApp();
  expect((await hook(app, prPayload("labeled", 7, SHA1))).body.ignored).toContain("labeled");
  expect((await hook(app, { ...prPayload("opened", 7, SHA1), pull_request: { ...prPayload("opened", 7, SHA1).pull_request, base: { repo: { full_name: "other/repo" } } } })).body.ignored).toContain("other/repo");
  expect((await hook(app, { action: "opened" })).status).toBe(400);
  repo.putSource({ ...repo.getSource("shop")!, previews: 0 });
  expect((await hook(app, prPayload("opened", 7, SHA1))).body.ignored).toContain("previews are off");
  expect(repo.getApp("shop-pr-7")).toBeUndefined();
  expect(deploys.length).toBe(0);
});

test("an existing app with the preview's name is never taken over", async () => {
  const app = buildApp();
  repo.createApp({ name: "shop-pr-9", prefix: "shop-pr-9", description: "someone else's", managed: 1, desiredNodes: 1, nodeImage: null, healthPath: "/", createdBy: "t" });
  const r = await hook(app, prPayload("opened", 9, SHA1));
  expect(r.status).toBe(409);
  expect(deploys.length).toBe(0);
  expect((await hook(app, prPayload("closed", 9, SHA1))).status).toBe(409);
  expect(repo.getApp("shop-pr-9")).toBeTruthy();
});

test("HMAC is still enforced for pull_request events", async () => {
  const app = buildApp();
  const body = JSON.stringify(prPayload("opened", 7, SHA1));
  const bad = await app.request("/hooks/github/shop", { method: "POST", headers: { "x-github-event": "pull_request", "x-hub-signature-256": "sha256=00" }, body });
  expect(bad.status).toBe(401);
  const none = await app.request("/hooks/github/shop", { method: "POST", headers: { "x-github-event": "pull_request" }, body });
  expect(none.status).toBe(401);
  expect((await hook(app, prPayload("opened", 7, SHA1), "pull_request", "wrong")).status).toBe(401);
  expect(repo.getApp("shop-pr-7")).toBeUndefined();
  expect(deploys.length).toBe(0);
  expect(repo.listAudit()[0]).toMatchObject({ actor: "github", action: "webhook", outcome: "denied" });
});

test("comment upsert: patches by id, finds its own comment by marker, else posts", async () => {
  const src = { repo: "acme/shop", token: "ghp_test" };
  comments.push({ id: 5, body: "someone else" }, { id: 6, body: `${commentMarker("shop-pr-1")}\nold` });
  expect(await upsertPrComment(src, 1, "shop-pr-1", null, "new")).toEqual({ id: 6 });
  expect(comments.find((c) => c.id === 6)!.body).toBe(`${commentMarker("shop-pr-1")}\nnew`);
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  expect(await upsertPrComment(src, 1, "shop-pr-1", 6, "again")).toEqual({ id: 6 });
  // Deleted on GitHub: posts a fresh one.
  comments = comments.filter((c) => c.id !== 6);
  const r = await upsertPrComment(src, 1, "shop-pr-1", 6, "fresh");
  expect(r.id).not.toBe(6);
  expect(comments.find((c) => c.id === r.id)!.body).toContain("fresh");
  expect(await upsertPrComment({ repo: "acme/shop", token: null }, 1, "shop-pr-1", null, "x")).toMatchObject({ id: null, error: expect.stringContaining("token") });
});

test("webhook registration subscribes to push and pull_request", async () => {
  await ensureWebhook({ repo: "acme/shop", token: "ghp_test" }, "https://console.example.com/hooks/github/shop", "s3cret");
  const post = calls.find((c) => c.method === "POST" && c.path === "/hooks")!;
  expect(post.body.events).toEqual(["push", "pull_request"]);
  expect(JSON.stringify(calls.map((c) => c.body))).not.toContain("ghp_test"); // the token only travels in the header
});

test("API: source settings, list, redeploy, delete; labels in /api/apps; viewers can't change", async () => {
  const app = buildApp();
  const op = { authorization: `Bearer ${mintToken({ name: "ci", role: "operator", createdBy: "t" }).secret}`, "content-type": "application/json" };
  const viewer = { authorization: `Bearer ${mintToken({ name: "v", role: "viewer", createdBy: "t" }).secret}` };
  // Source: preview fields round-trip and are kept when omitted.
  const put = (await (await app.request("/api/apps/shop/source", { method: "PUT", headers: op, body: JSON.stringify({ repo: "acme/shop", path: "web", previews: true, previewDomain: "Previews.Example.org", previewNodes: 1 }) })).json()) as any;
  expect(put).toMatchObject({ previews: true, previewDomain: "previews.example.org", previewNodes: 1, previewForks: false, previewDomainEffective: "previews.example.org" });
  expect(put.webhook.ok).toBe(true);
  expect(calls.find((c) => c.method === "POST" && c.path === "/hooks")!.body.events).toContain("pull_request");
  await app.request("/api/apps/shop/source", { method: "PUT", headers: op, body: JSON.stringify({ repo: "acme/shop", path: "web" }) });
  expect(repo.getSource("shop")).toMatchObject({ previews: 1, previewDomain: "previews.example.org" });
  await app.request("/api/apps/shop/source", { method: "PUT", headers: op, body: JSON.stringify({ repo: "acme/shop", path: "web", previewDomain: "" }) });
  expect(repo.getSource("shop")!.previewDomain).toBeNull();
  expect((await app.request("/api/apps/shop/source", { method: "PUT", headers: op, body: JSON.stringify({ repo: "https://example.com/a.tgz", previews: true }) })).status).toBe(400);
  expect((await app.request("/api/apps/shop/source", { method: "PUT", headers: op, body: JSON.stringify({ repo: "acme/shop", previewDomain: "not a domain" }) })).status).toBe(400);

  await hook(app, prPayload("opened", 7, SHA1));
  await finish(0);
  const list = (await (await app.request("/api/apps/shop/previews", { headers: viewer })).json()) as any[];
  expect(list).toEqual([expect.objectContaining({ app: "shop-pr-7", kind: "pr", pr: 7, status: "ready", commit: SHA1, url: "https://shop-pr-7.dataassit.com", pullUrl: "https://github.com/acme/shop/pull/7", title: "Feature 7" })]);
  const apps = (await (await app.request("/api/apps", { headers: viewer })).json()) as any[];
  expect(apps.find((a) => a.name === "shop-pr-7").preview).toMatchObject({ of: "shop", kind: "pr", pr: 7, url: "https://shop-pr-7.dataassit.com" });
  expect(apps.find((a) => a.name === "shop").preview).toBeNull();

  expect((await app.request("/api/apps/shop/previews/7/redeploy", { method: "POST", headers: viewer })).status).toBe(403);
  expect((await app.request("/api/apps/shop/previews/7", { method: "DELETE", headers: viewer })).status).toBe(403);
  // Redeploy builds the PR's current head on GitHub.
  pulls[7] = { state: "open", title: "Feature 7", user: { login: "dev" }, head: { sha: SHA2, ref: "feature-7", repo: { full_name: "acme/shop" } } };
  const rd = await app.request("/api/apps/shop/previews/7/redeploy", { method: "POST", headers: op });
  expect(rd.status).toBe(202);
  expect(deploys[1]!.sha).toBe(SHA2);
  expect(repo.listAudit().some((a) => a.action === "preview.redeploy")).toBe(true);
  pulls[7].state = "closed";
  await finish(1);
  expect((await app.request("/api/apps/shop/previews/7/redeploy", { method: "POST", headers: op })).status).toBe(409);
  expect((await app.request("/api/apps/shop/previews/99/redeploy", { method: "POST", headers: op })).status).toBe(404);
  expect((await app.request("/api/apps/shop/previews/abc/redeploy", { method: "POST", headers: op })).status).toBe(400);
  // Delete.
  const del = await app.request("/api/apps/shop/previews/7", { method: "DELETE", headers: op });
  expect(del.status).toBe(200);
  expect(repo.getApp("shop-pr-7")).toBeUndefined();
  expect(comments[0]!.body).toContain("Removed (removed by ci (API token))");
  expect((await app.request("/api/apps/shop/previews/7", { method: "DELETE", headers: op })).status).toBe(200); // row remains, idempotent
  expect((await app.request("/api/apps/shop/previews/42", { method: "DELETE", headers: op })).status).toBe(404);
  expect(((await (await app.request("/api/apps/shop/previews", { headers: viewer })).json()) as any[]).length).toBe(0);
  expect(((await (await app.request("/api/apps/shop/previews?all=1", { headers: viewer })).json()) as any[])[0]).toMatchObject({ pr: 7, status: "closed" });
});

test("preview domain falls back to APP_DOMAIN; no domain means no route", async () => {
  const app = buildApp();
  config.previewDomain = "";
  expect((await hook(app, prPayload("opened", 1, SHA1))).body.url).toBe("https://shop-pr-1.example.com");
  config.appDomain = "";
  const r = await hook(app, prPayload("opened", 2, SHA1));
  expect(r.body.url).toBeNull();
  expect(repo.listRoutes().some((x) => x.app === "shop-pr-2")).toBe(false);
  expect(comments.find((c) => c.body.includes("shop-pr-2"))!.body).toContain("PREVIEW_DOMAIN");
});

test("PR previews are left out of the backup control", () => {
  repo.createApp({ name: "shop-pr-7", prefix: "shop-pr-7", description: "Preview of shop (PR #7)", managed: 1, desiredNodes: 1, nodeImage: null, healthPath: "/", createdBy: "t" });
  const now = Math.floor(Date.now() / 1000);
  const p = (app: string, backupJobs: number): AppPosture => ({ app, liveVersion: "v1", scanId: null, scannedAt: null, scanStatus: null, decision: null, reasons: [], summary: null, configRules: [], lastBackup: backupJobs ? now : null, backupJobs, targets: [] });
  const b = controls([p("shop", 1), p("shop-pr-7", 0)]).find((c) => c.id === "backups")!;
  expect(b.status).toBe("pass");
  expect(b.facts.join(" ")).not.toContain("shop-pr-7");
});

test("catalog: preview tools exist for MCP and set_source takes the preview fields", () => {
  const names = mcpTools().map((t) => t.name);
  for (const t of ["list_previews", "redeploy_preview", "delete_preview"]) expect(names).toContain(t);
  const set = OPS.find((o) => o.tool === "set_source")!;
  for (const k of ["previews", "previewDomain", "previewNodes", "previewForks"]) expect(set.params).toHaveProperty(k);
  expect((mcpTools().find((t) => t.name === "delete_preview") as any).annotations).toMatchObject({ destructiveHint: true });
});
