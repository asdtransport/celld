import { config } from "../config";
import type { App, AppSource, PrPreview } from "../db/schema";
import * as repo from "../lib/repo";
import { isPreviewApp, previewParentOf } from "../lib/previews";
import { DeployError, deployFromSource } from "./deploy";
import { scaleNodes } from "./fleet";
import { commitStatus, getPull, upsertPrComment } from "./github";
import { syncLb } from "./network";
import { fetchSource, isGithubRepo } from "./source";

// Pull request previews (Vercel-style): every open PR on an app's repo gets its own app
// <app>-pr-<n> (own nodes, own empty data) at https://<app>-pr-<n>.<previewDomain>, built from the
// PR's head commit. FleetIQ keeps one comment on the PR up to date with the URL, status and commit,
// and removes everything when the PR is closed or merged.

export class PreviewError extends Error { constructor(m: string, public status = 400) { super(m); } }

export const prPreviewName = (app: string, pr: number) => `${app}-pr-${pr}`;
export const previewDescription = (parent: string, pr: number) => `Preview of ${parent} (PR #${pr})`;
export const previewDomainOf = (src: Pick<AppSource, "previewDomain"> | null | undefined) => (src?.previewDomain || config.previewDomain || config.appDomain || "").toLowerCase();
export const prPreviewHost = (app: string, pr: number, src: Pick<AppSource, "previewDomain"> | null | undefined) => {
  const d = previewDomainOf(src);
  return d ? `${prPreviewName(app, pr)}.${d}` : null;
};

// ---- Side effects, swappable in tests (Docker, the load balancer and the builder aren't there) ----
export interface PreviewDeploy { pr: number; headRef: string | null; actor: string; onDone: (ok: boolean, deployment: string) => void }
export interface PreviewDeps {
  deploy: (app: App, src: AppSource, sha: string, o: PreviewDeploy) => Promise<{ id: string }>;
  scale: (app: App, nodes: number) => Promise<unknown>;
  syncLb: () => Promise<unknown>;
}
const consoleBase = () => config.publicUrl;
async function watch(id: string, onDone: (ok: boolean, id: string) => void) {
  const until = Date.now() + config.buildTimeoutMs + 30 * 60_000;
  while (Date.now() < until) {
    const d = repo.getDeployment(id);
    if (!d) return;
    if (d.status !== "running") return onDone(d.status === "succeeded", id);
    await Bun.sleep(2_000);
  }
}
const defaults: PreviewDeps = {
  deploy: async (app, src, sha, o) => {
    const d = await deployFromSource(app, {
      label: `${src.repo}@${sha.slice(0, 7)} (PR #${o.pr})`, path: src.path, checks: !!src.checks, sourceKind: "git", branch: o.headRef,
      fetch: () => fetchSource(src, sha),
      report: (state, s, desc) => commitStatus(src, s, state, desc, consoleBase() ? `${consoleBase()}/app?name=${encodeURIComponent(app.name)}` : "", `fleetiq/${app.name}`),
    }, o.actor);
    void watch(d.id, o.onDone);
    return d;
  },
  scale: (app, n) => scaleNodes(app, n),
  syncLb: () => syncLb(),
};
let deps: PreviewDeps = { ...defaults };
export function setPreviewDeps(d: Partial<PreviewDeps> | null) { deps = d ? { ...deps, ...d } : { ...defaults }; }

// One change at a time per preview (opened + synchronize can arrive together).
const chains = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  chains.set(key, next);
  void next.finally(() => { if (chains.get(key) === next) chains.delete(key); }).catch(() => {});
  return next;
}
// A push to the PR while its preview is building: build again once the running one ends.
const pending = new Map<string, string>(); // preview -> actor

// ---- The PR comment ----
const STATUS: Record<string, string> = { building: "Building", ready: "Ready", failed: "Failed", closed: "Removed" };
export function renderComment(row: PrPreview, note?: string): string {
  const url = row.host ? `https://${row.host}` : null;
  const base = consoleBase();
  const consoleLink = base ? `${base}/app?name=${encodeURIComponent(row.app)}` : null;
  const status = row.status === "closed" ? `${STATUS.closed}${note ? ` (${note})` : ""}` : STATUS[row.status] ?? row.status;
  const lines = [
    `**FleetIQ preview** of \`${row.parent}\` for this pull request`,
    "",
    "| | |",
    "|---|---|",
    `| Preview | ${row.status === "closed" ? (url ? `~~${url}~~` : "removed") : url ? `[${url.replace(/^https:\/\//, "")}](${url})` : "no address: set a preview domain (PREVIEW_DOMAIN) on FleetIQ"} |`,
    `| Status | ${status} |`,
    `| Commit | ${row.headSha ? `\`${row.headSha.slice(0, 7)}\`` : "-"} |`,
    `| App | ${consoleLink ? `[${row.app}](${consoleLink})` : `\`${row.app}\``} |`,
    `| Updated | ${new Date().toISOString().replace(/\.\d+Z$/, "Z")} |`,
  ];
  if (row.status === "failed") lines.push("", "The build or deploy failed; the deploy log is on the app page in FleetIQ.");
  if (row.status === "closed") lines.push("", "The preview app, its nodes and its address were removed. Its data stays in the fleet bucket.");
  if (row.status !== "closed" && note) lines.push("", note);
  return lines.join("\n");
}
async function comment(name: string, note?: string) {
  const row = repo.getPrPreview(name); if (!row) return;
  const src = repo.getSource(row.parent); if (!src) return;
  const r = await upsertPrComment(src, row.pr, name, row.commentId, renderComment(row, note));
  if (r.id && r.id !== row.commentId) repo.updatePrPreview(name, { commentId: r.id });
  if (r.error) repo.writeAudit({ actor: "fleetiq", action: "preview.comment", target: name, outcome: "failed", detail: r.error.slice(0, 300) });
}

// ---- Build ----
async function startDeploy(name: string, actor: string): Promise<{ deployment: string | null; queued: boolean }> {
  const row = repo.getPrPreview(name); const app = repo.getApp(name); const src = row && repo.getSource(row.parent);
  if (!row || !app || !src || !row.headSha) throw new PreviewError(`preview ${name} is not ready to build`, 409);
  repo.updatePrPreview(name, { status: "building" });
  try {
    const d = await deps.deploy(app, src, row.headSha, { pr: row.pr, headRef: row.headRef, actor, onDone: (ok, id) => void finished(name, ok, id) });
    repo.updatePrPreview(name, { deployment: d.id });
    await comment(name);
    return { deployment: d.id, queued: false };
  } catch (e: any) {
    if (e instanceof DeployError && e.status === 409) {
      pending.set(name, actor);
      await comment(name, "A newer commit will build when the current build ends.");
      return { deployment: null, queued: true };
    }
    repo.updatePrPreview(name, { status: "failed" });
    await comment(name);
    throw e;
  }
}
async function finished(name: string, ok: boolean, deployment: string) {
  const row = repo.getPrPreview(name);
  if (!row || row.status === "closed" || !repo.getApp(name)) return;
  const next = pending.get(name);
  if (next !== undefined) { pending.delete(name); await startDeploy(name, next).catch(() => {}); return; }
  repo.updatePrPreview(name, { status: ok ? "ready" : "failed", deployment });
  await comment(name);
}

export interface PrInfo { pr: number; sha: string; ref: string | null; title: string | null; author: string | null }

// Create (or refresh) the preview app and route for a PR, then build its head commit.
export function openPreview(parent: App, src: AppSource, info: PrInfo, actor: string) {
  const name = prPreviewName(parent.name, info.pr);
  return serial(name, async () => {
    if (name.length > 63) throw new PreviewError(`${name} is longer than 63 characters; use a shorter app name for PR previews`);
    if (!/^[0-9a-f]{40}$/.test(info.sha)) throw new PreviewError("the pull request has no head commit");
    const prev = repo.getPrPreview(name);
    let app = repo.getApp(name);
    if (app && (prev?.parent !== parent.name || app.description !== previewDescription(parent.name, info.pr)))
      throw new PreviewError(`${name} exists and isn't the PR #${info.pr} preview of ${parent.name}`, 409);
    const created = !app;
    if (!app) {
      const nodes = Math.max(1, Math.min(src.previewNodes || 1, 3));
      app = repo.createApp({ name, prefix: name, description: previewDescription(parent.name, info.pr), managed: 1, desiredNodes: nodes, nodeImage: parent.nodeImage, healthPath: parent.healthPath, createdBy: actor });
      repo.writeAudit({ actor, action: "app.create", target: name, outcome: "ok", detail: `preview of ${parent.name} for PR #${info.pr}, ${nodes} node${nodes === 1 ? "" : "s"}` });
      await deps.scale(app, nodes).catch(() => {});
    }
    let host = prPreviewHost(parent.name, info.pr, src);
    let note: string | undefined;
    if (host) {
      const r = repo.listRoutes().find((x) => x.host === host);
      if (!r) { repo.upsertRoute(host, name); repo.writeAudit({ actor, action: "route.set", target: host, outcome: "ok", detail: `→ ${name} (PR preview)` }); }
      else if (r.app !== name) { note = `${host} already routes to ${r.app}; the preview has no address until that route is removed.`; host = null; }
    }
    await deps.syncLb().catch(() => {});
    repo.putPrPreview({ app: name, parent: parent.name, pr: info.pr, headSha: info.sha, headRef: info.ref, title: info.title, author: info.author, commentId: prev?.commentId ?? null, status: "building", deployment: prev?.deployment ?? null, host });
    const d = await startDeploy(name, actor);
    if (note) await comment(name, note);
    return { preview: name, url: host ? `https://${host}` : null, created, ...d };
  });
}

// Remove a PR's preview: route, nodes, app. The row stays (status closed) so a reopen reuses the comment.
export function closePreview(parent: string, pr: number, actor: string, reason: string) {
  const name = prPreviewName(parent, pr);
  return serial(name, async () => {
    const row = repo.getPrPreview(name); const app = repo.getApp(name);
    if (!row && !app) return { preview: name, removed: false };
    if (app && app.description !== previewDescription(parent, pr)) throw new PreviewError(`${name} isn't the PR #${pr} preview of ${parent}`, 409);
    pending.delete(name);
    const routes = repo.listRoutes().filter((r) => r.app === name);
    for (const r of routes) repo.deleteRoute(r.host);
    if (app) {
      await deps.scale(app, 0).catch(() => {});
      repo.deleteApp(name);
      repo.writeAudit({ actor, action: "app.remove", target: name, outcome: "ok", detail: `PR #${pr} preview of ${parent} (${reason}); ${routes.length} route${routes.length === 1 ? "" : "s"} removed; bucket data kept` });
    }
    await deps.syncLb().catch(() => {});
    if (row) { repo.updatePrPreview(name, { status: "closed" }); await comment(name, reason); }
    return { preview: name, removed: !!app };
  });
}

// Build the PR again: its current head on GitHub if FleetIQ can ask, else the last commit it saw.
export async function redeployPreview(parent: App, src: AppSource, pr: number, actor: string) {
  const row = repo.getPrPreview(prPreviewName(parent.name, pr));
  if (!row || row.parent !== parent.name || row.status === "closed") throw new PreviewError(`no open preview for PR #${pr} of ${parent.name}`, 404);
  const gh = await getPull(src, pr).catch(() => null);
  if (gh && gh.state && gh.state !== "open") throw new PreviewError(`PR #${pr} is ${gh.state} on GitHub; remove the preview instead`, 409);
  if (gh && isFork(src, gh) && !src.previewForks) throw new PreviewError(`PR #${pr} comes from a fork and fork previews are off for ${parent.name}`, 403);
  const sha = typeof gh?.head?.sha === "string" && /^[0-9a-f]{40}$/.test(gh.head.sha) ? gh.head.sha : row.headSha ?? "";
  return openPreview(parent, src, { pr, sha, ref: gh?.head?.ref ?? row.headRef, title: gh?.title ?? row.title, author: gh?.user?.login ?? row.author }, actor);
}

const isFork = (src: Pick<AppSource, "repo">, pull: any) => {
  const head = String(pull?.head?.repo?.full_name ?? "");
  return !head || head.toLowerCase() !== src.repo.toLowerCase();
};

// ---- The webhook ----
export const PR_ACTIONS = ["opened", "reopened", "synchronize", "closed"] as const;
export async function handlePullRequestEvent(parent: App, src: AppSource, p: any): Promise<{ status: 200 | 202 | 400 | 409 | 422 | 500; body: Record<string, unknown> }> {
  if (!src.previews) return { status: 200, body: { ok: true, ignored: "pull request previews are off for this application" } };
  if (isPreviewApp(parent)) return { status: 200, body: { ok: true, ignored: "previews don't get previews" } };
  if (!isGithubRepo(src.repo)) return { status: 200, body: { ok: true, ignored: "previews need a GitHub repo source" } };
  const action = String(p?.action ?? "");
  if (!(PR_ACTIONS as readonly string[]).includes(action)) return { status: 200, body: { ok: true, ignored: `pull_request action ${action}` } };
  const pull = p?.pull_request; const pr = Number(p?.number ?? pull?.number);
  if (!pull || !Number.isInteger(pr) || pr <= 0) return { status: 400, body: { error: "bad pull_request payload" } };
  const base = String(pull?.base?.repo?.full_name ?? p?.repository?.full_name ?? "");
  if (base && base.toLowerCase() !== src.repo.toLowerCase()) return { status: 200, body: { ok: true, ignored: `PR is on ${base}, the source is ${src.repo}` } };
  const name = prPreviewName(parent.name, pr);
  try {
    if (action === "closed") {
      const r = await closePreview(parent.name, pr, `github: PR #${pr} ${pull.merged ? "merged" : "closed"}`, pull.merged ? "PR merged" : "PR closed");
      return { status: 200, body: { ok: true, action, ...r } };
    }
    // Code from a fork would run on this server: refuse unless the app opted in.
    if (isFork(src, pull) && !src.previewForks) {
      repo.writeAudit({ actor: "github", action: "preview.refuse", target: name, outcome: "denied", detail: `PR #${pr} from fork ${String(pull?.head?.repo?.full_name ?? "unknown")}; fork previews are off` });
      return { status: 200, body: { ok: true, ignored: "PR comes from a fork; fork previews are off for this application (previewForks)" } };
    }
    const r = await openPreview(parent, src, { pr, sha: String(pull?.head?.sha ?? ""), ref: pull?.head?.ref ? String(pull.head.ref).slice(0, 200) : null, title: pull?.title ? String(pull.title).slice(0, 200) : null, author: pull?.user?.login ? String(pull.user.login).slice(0, 60) : null },
      `github: PR #${pr} ${action} by ${String(p?.sender?.login ?? pull?.user?.login ?? "unknown").slice(0, 60)}`);
    return { status: 202, body: { ok: true, action, ...r } };
  } catch (e: any) {
    if (e instanceof PreviewError || e instanceof DeployError) return { status: (e.status === 409 ? 409 : e.status === 400 ? 400 : 422) as 409 | 400 | 422, body: { error: e.message } };
    console.error(e);
    return { status: 500, body: { error: "internal" } };
  }
}

// ---- Listing ----
export function previewsOf(parent: string, opts: { all?: boolean } = {}) {
  const routes = repo.listRoutes();
  const rows = new Map(repo.listPrPreviews(parent).map((r) => [r.app, r]));
  const live = repo.listApps().filter((a) => previewParentOf(a) === parent).map((a) => {
    const row = rows.get(a.name); rows.delete(a.name);
    const host = routes.find((r) => r.app === a.name)?.host ?? null;
    return { app: a.name, url: host ? `https://${host}` : null, createdAt: a.createdAt, ...(row ? prFields(row) : { kind: "cli" as const }) };
  });
  const closed = opts.all ? [...rows.values()].map((row) => ({ app: row.app, url: null, createdAt: row.createdAt, ...prFields(row) })) : [];
  return [...live, ...closed];
}
const prFields = (r: PrPreview) => ({
  kind: "pr" as const, pr: r.pr, status: r.status, commit: r.headSha, headRef: r.headRef, title: r.title, author: r.author, deployment: r.deployment, updatedAt: r.updatedAt,
  pullUrl: isGithubRepo(repo.getSource(r.parent)?.repo ?? "") ? `https://github.com/${repo.getSource(r.parent)!.repo}/pull/${r.pr}` : null,
});

// The label /api/apps shows on a preview app.
export function previewLabel(a: App): null | { of: string; kind: "cli" | "pr"; pr?: number; status?: string; commit?: string | null; url: string | null; pullUrl?: string | null } {
  const of = previewParentOf(a); if (!of) return null;
  const host = repo.listRoutes().find((r) => r.app === a.name)?.host ?? null;
  const row = repo.getPrPreview(a.name);
  if (!row) return { of, kind: "cli", url: host ? `https://${host}` : null };
  const f = prFields(row);
  return { of, kind: "pr", pr: row.pr, status: row.status, commit: row.headSha, url: host ? `https://${host}` : null, pullUrl: f.pullUrl };
}
