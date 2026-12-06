---
title: Pull request previews
description: A live copy of the app for every open pull request, Vercel-style.
---

Turn on **pull request previews** for an application with a GitHub source, and every pull request
opened against its repo gets its own copy of the app:

- an app named `<app>-pr-<n>` (managed nodes, its **own empty data**), built from the PR's head commit
  with the same repo, project folder and checks as the app;
- a route `https://<app>-pr-<n>.<preview domain>` (the edge gets its certificate on the first visit);
- one comment on the PR with the URL, the build status (Building, Ready, Failed, Removed) and the
  commit, kept up to date as you push. Each build is also reported on the commit as `fleetiq/<app>-pr-<n>`.

When the PR is closed or merged, FleetIQ removes the route, scales the preview to 0, deletes the
preview app and marks the comment **Removed**. The preview's bucket data is kept (like any removed
app); reopening the PR brings the preview back and reuses the same comment.

## Turn it on

1. **DNS.** Point a wildcard at the edge for the preview domain, e.g. `*.dataassit.com` (an `A`/`CNAME`
   record). Previews are one label under the domain, so `*.<domain>` covers them all.
2. **Server default.** Set `PREVIEW_DOMAIN=dataassit.com` on FleetIQ (falls back to `APP_DOMAIN`,
   which defaults to the console's domain without `console.`).
3. **Token.** The app's GitHub token (or the server's `GITHUB_TOKEN`) needs, on the repo:
   Contents read (private repos), Webhooks read/write, Commit statuses read/write and
   **Pull requests read/write** (for the comment).
4. **Source.** App → Git source → tick **Pull request previews** (console), or:

   ```bash
   curl -X PUT $CONSOLE/api/apps/shop/source -H "authorization: Bearer $FIQ" -H 'content-type: application/json' \
     -d '{"repo":"acme/shop","path":"web","previews":true,"previewNodes":1}'
   ```

   Saving with a token registers (or updates) the webhook with the **push** and **pull_request**
   events. For an existing webhook, press **Register webhook on GitHub** once (or
   `POST /api/apps/<app>/source/webhook`) so GitHub starts sending `pull_request`.

| Source field | Default | Meaning |
|---|---|---|
| `previews` | `false` | build a preview for each open PR |
| `previewDomain` | `PREVIEW_DOMAIN`, else `APP_DOMAIN` | domain the preview hosts live under; `""` = server default |
| `previewNodes` | `1` | nodes per preview (1 to 3) |
| `previewForks` | `false` | also build PRs whose head is in a fork |

Omitting a preview field on `PUT /source` keeps its current value.

## What triggers what

| `pull_request` action | FleetIQ does |
|---|---|
| `opened`, `reopened` | create `<app>-pr-<n>` (if missing) with `previewNodes` nodes and its route, build the head commit, post or update the comment |
| `synchronize` (a push to the PR) | build the new head commit; a push during a running build is queued and built when it ends |
| `closed` (merged or not) | remove the route, scale to 0, delete the app, update the comment |
| anything else (`labeled`, `edited`...) | ignored |

Every delivery is checked against the source's webhook secret (HMAC-SHA256, `X-Hub-Signature-256`),
exactly like push deploys; an unsigned or wrongly signed delivery gets 401 and is logged as denied.

## Forks

A PR from a fork would run someone else's code on this server (the build and the Worker), so
**fork PRs are refused by default**: FleetIQ answers the delivery with `ignored`, builds nothing and
writes a `preview.refuse` (denied) entry to the activity log. Set `previewForks: true` only for repos
where every contributor is trusted.

## Policy and compliance

- Preview builds go through the same scan and policy gate as any Git deploy, with the PR's head
  branch as the branch. If the policy limits `allowedBranches`, previews of other branches are
  blocked: add a `rule` waiver for `branch` on app `*`, or leave `allowedBranches` empty.
- Previews (`Preview of <app> ...`) are left out of the backup control (A1.2): they are throwaway copies.
- Every create, route, removal and refusal is in the activity log.

## API and MCP

| Method | Path | MCP tool | Does |
|---|---|---|---|
| GET | `/api/apps/:name/previews` | `list_previews` | PR previews (`kind: "pr"`, `pr`, `status`, `commit`, `url`, `pullUrl`, `title`, `author`) and CLI previews (`kind: "cli"`); `?all=1` adds closed PRs |
| POST | `/api/apps/:name/previews/:n/redeploy` | `redeploy_preview` | build PR `n` again from its current head on GitHub (recreates the app and route if needed) |
| DELETE | `/api/apps/:name/previews/:n` | `delete_preview` | remove PR `n`'s preview now; the comment says who removed it |
| PUT | `/api/apps/:name/source` | `set_source` | takes `previews`, `previewDomain`, `previewNodes`, `previewForks` |

`GET /api/apps` labels each preview app with `preview: { of, kind, pr, status, commit, url, pullUrl }`
(`null` for normal apps); the console shows a **Preview** tag with the parent app, PR link and
address, and the app page lists its previews with Redeploy and Remove.

## Troubleshooting

- **No comment on the PR.** The token lacks Pull requests write; the activity log has a
  `preview.comment` failure with GitHub's answer.
- **Nothing happens on a new PR.** Check the webhook on GitHub has the *Pull requests* event
  (Register webhook on GitHub fixes it) and that previews are on for the app.
- **Preview URL has no certificate.** The wildcard DNS doesn't point at the edge yet, or the host
  already routes to another app (the comment says so).
- **App name too long.** `<app>-pr-<n>` must fit in 63 characters.
