import { test, expect } from "bun:test";
import worker from "./worker.js";

test("health answers ok", async () => {
  const r = await worker.fetch(new Request("https://x/api/health"), { VERSION: "0.1.0" });
  expect(r.status).toBe(200);
  expect((await r.json()).ok).toBe(true);
});
test("any path answers 200 with the app name", async () => {
  const r = await worker.fetch(new Request("https://x/anything"), {});
  expect(r.status).toBe(200);
  expect((await r.json()).app).toBe("routecheck");
});
test("version reports the commit FleetIQ injected", async () => {
  const r = await worker.fetch(new Request("https://x/api/version"), { VERSION: "0.1.1", GIT_COMMIT_SHORT: "abc1234" });
  expect(await r.json()).toEqual({ app: "routecheck", version: "0.1.1", commit: "abc1234" });
});
