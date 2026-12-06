import { config } from "../config";
import type { AppSource } from "../db/schema";
import { isGithubRepo } from "./source";

// The write side of GitHub: register FleetIQ's webhook on the repo and report each build back as a
// commit status (the check mark next to a commit). Needs a token with Webhooks: read/write and
// Commit statuses: read/write on the repo (fine-grained), or admin:repo_hook + repo:status (classic).
// Pull request previews also comment on the PR: Pull requests (or Issues): read/write.

export class GithubError extends Error { constructor(m: string, public status = 502) { super(m); } }
const tokenOf = (src: Pick<AppSource, "token">) => src.token || config.githubToken || null;

async function gh<T = any>(src: Pick<AppSource, "repo" | "token">, method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T }> {
  const token = tokenOf(src);
  if (!token) throw new GithubError("no GitHub token: add one to the app's Git source (or GITHUB_TOKEN on FleetIQ)", 400);
  const r = await fetch(`${config.githubApi}/repos/${src.repo}${path}`, {
    method, signal: AbortSignal.timeout(20_000),
    headers: { accept: "application/vnd.github+json", "user-agent": "fleetiq", "x-github-api-version": "2022-11-28", authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch((e) => { throw new GithubError(`GitHub unreachable: ${e.message}`); });
  const data = (await r.json().catch(() => ({}))) as T;
  return { ok: r.ok, status: r.status, data };
}
const why = (r: { status: number; data: any }, need: string) =>
  r.status === 404 || r.status === 403 ? `GitHub refused (HTTP ${r.status}); the token needs ${need} on this repo` : `GitHub HTTP ${r.status}: ${r.data?.message ?? ""}`;

// Events FleetIQ's webhook listens to: push (deploy on push) and pull_request (PR previews).
export const WEBHOOK_EVENTS = ["push", "pull_request"];

// Create the webhook, or bring an existing one for this URL in line (secret, JSON, events, active).
export async function ensureWebhook(src: Pick<AppSource, "repo" | "token">, url: string, secret: string): Promise<{ id: number; action: "created" | "updated" }> {
  if (!isGithubRepo(src.repo)) throw new GithubError("webhooks need a GitHub repo (owner/name)", 400);
  const cfg = { url, content_type: "json", secret, insecure_ssl: "0" };
  const list = await gh<any[]>(src, "GET", "/hooks?per_page=100");
  if (!list.ok) throw new GithubError(why(list, "Webhooks: read and write"), list.status === 404 || list.status === 403 ? 403 : 502);
  const found = (list.data ?? []).find((h) => h.config?.url === url);
  if (found) {
    const r = await gh(src, "PATCH", `/hooks/${found.id}`, { config: cfg, events: WEBHOOK_EVENTS, active: true });
    if (!r.ok) throw new GithubError(why(r, "Webhooks: read and write"));
    return { id: found.id, action: "updated" };
  }
  const r = await gh<any>(src, "POST", "/hooks", { name: "web", config: cfg, events: WEBHOOK_EVENTS, active: true });
  if (!r.ok) throw new GithubError(why(r, "Webhooks: read and write"));
  return { id: r.data.id, action: "created" };
}

// Is the webhook on GitHub, and did GitHub's last delivery get through?
export async function webhookStatus(src: Pick<AppSource, "repo" | "token">, url: string) {
  if (!isGithubRepo(src.repo) || !tokenOf(src)) return { known: false as const, reason: tokenOf(src) ? "not a GitHub repo" : "no GitHub token on the source" };
  const list = await gh<any[]>(src, "GET", "/hooks?per_page=100").catch(() => null);
  if (!list?.ok) return { known: false as const, reason: list ? why(list, "Webhooks: read") : "GitHub unreachable" };
  const h = (list.data ?? []).find((x) => x.config?.url === url);
  if (!h) return { known: true as const, registered: false };
  return { known: true as const, registered: true, id: h.id, active: !!h.active, contentType: h.config?.content_type ?? null, events: h.events ?? [], last: h.last_response ? { code: h.last_response.code ?? null, status: h.last_response.status ?? null, message: h.last_response.message ?? null } : null };
}

export async function removeWebhook(src: Pick<AppSource, "repo" | "token">, url: string) {
  const list = await gh<any[]>(src, "GET", "/hooks?per_page=100");
  const found = list.ok ? (list.data ?? []).find((h) => h.config?.url === url) : null;
  if (found) await gh(src, "DELETE", `/hooks/${found.id}`);
  return !!found;
}

// Commit status: never fails a deploy; returns a line for the deploy log.
export async function commitStatus(src: Pick<AppSource, "repo" | "token">, sha: string, state: "pending" | "success" | "failure" | "error", description: string, targetUrl: string, context: string): Promise<string> {
  if (!isGithubRepo(src.repo) || !/^[0-9a-f]{40}$/.test(sha)) return "";
  if (!tokenOf(src)) return "GitHub status not reported (no token on the Git source)";
  try {
    const r = await gh(src, "POST", `/statuses/${sha}`, { state, description: description.slice(0, 140), target_url: targetUrl || undefined, context });
    return r.ok ? `GitHub: marked ${sha.slice(0, 7)} ${state}` : `GitHub status not reported: ${why(r, "Commit statuses: read and write")}`;
  } catch (e: any) { return `GitHub status not reported: ${e.message}`; }
}

// ---- Pull request previews ----
// The comment carries a hidden marker so FleetIQ finds its own comment again even if it lost the id.
export const commentMarker = (preview: string) => `<!-- fleetiq-preview:${preview} -->`;

// Create or update FleetIQ's single comment on a PR. Returns the comment id (null if GitHub refused).
export async function upsertPrComment(src: Pick<AppSource, "repo" | "token">, pr: number, preview: string, commentId: number | null, body: string): Promise<{ id: number | null; error?: string }> {
  if (!isGithubRepo(src.repo)) return { id: null, error: "not a GitHub repo" };
  if (!tokenOf(src)) return { id: null, error: "no GitHub token on the source" };
  const text = `${commentMarker(preview)}\n${body}`;
  try {
    if (commentId) {
      const r = await gh(src, "PATCH", `/issues/comments/${commentId}`, { body: text });
      if (r.ok) return { id: commentId };
      if (r.status !== 404) return { id: commentId, error: why(r, "Pull requests: read and write") };
      // Deleted on GitHub: fall through and look for (or post) a fresh one.
    }
    const list = await gh<any[]>(src, "GET", `/issues/${pr}/comments?per_page=100`);
    const mine = list.ok ? (list.data ?? []).find((c) => typeof c?.body === "string" && c.body.includes(commentMarker(preview))) : null;
    if (mine) {
      const r = await gh(src, "PATCH", `/issues/comments/${mine.id}`, { body: text });
      return r.ok ? { id: mine.id } : { id: mine.id, error: why(r, "Pull requests: read and write") };
    }
    const r = await gh<any>(src, "POST", `/issues/${pr}/comments`, { body: text });
    return r.ok ? { id: r.data.id } : { id: null, error: why(r, "Pull requests: read and write") };
  } catch (e: any) { return { id: commentId, error: e.message }; }
}

// The PR as GitHub sees it now (head commit and state), for a manual redeploy.
export async function getPull(src: Pick<AppSource, "repo" | "token">, pr: number) {
  if (!isGithubRepo(src.repo) || !tokenOf(src)) return null;
  const r = await gh<any>(src, "GET", `/pulls/${pr}`).catch(() => null);
  return r?.ok ? r.data : null;
}
