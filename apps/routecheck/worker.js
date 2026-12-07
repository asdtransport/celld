// routecheck: answers every request with a small JSON body, so a public-route test can tell
// "the app answered" (200) from "Cloudflare Access sent me to sign in" (302).
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return Response.json({ ok: true, app: "routecheck", version: env.VERSION ?? null, commit: env.GIT_COMMIT_SHORT ?? null });
    // /api/version: which build is live, so a release can be checked against the approved commit
    if (url.pathname === "/api/version") return Response.json({ app: "routecheck", version: env.VERSION ?? null, commit: env.GIT_COMMIT_SHORT ?? "dev" });
    return Response.json({ app: "routecheck", public: true, path: url.pathname });
  },
};
