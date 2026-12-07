// routecheck: answers every request with a small JSON body, so a public-route test can tell
// "the app answered" (200) from "Cloudflare Access sent me to sign in" (302).
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return Response.json({ ok: true, app: "routecheck", version: env.VERSION ?? null, commit: env.GIT_COMMIT_SHORT ?? null });
    return Response.json({ app: "routecheck", public: true, path: url.pathname });
  },
};
