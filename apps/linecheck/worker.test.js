import { describe, expect, test } from "bun:test";
import worker, { shortVersion } from "./worker.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const get = (path, env = {}) => worker.fetch(new Request(`http://x${path}`), env);

describe("/api/version", () => {
  test("200, JSON content type, exact shape", async () => {
    const res = await get("/api/version", { VERSION: SHA });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.text()).toBe('{"app":"linecheck","version":"0123456"}');
  });
  test("app is linecheck and version is 7 chars for a 40-char SHA", async () => {
    const body = await (await get("/api/version", { VERSION: SHA })).json();
    expect(body.app).toBe("linecheck");
    expect(body.version).toHaveLength(7);
    expect(body.version).toBe(SHA.slice(0, 7));
  });
  test("dev when unset or empty", async () => {
    expect((await (await get("/api/version", {})).json()).version).toBe("dev");
    expect((await (await get("/api/version", { VERSION: "" })).json()).version).toBe("dev");
  });
  test("shortVersion helper", () => {
    expect(shortVersion(undefined)).toBe("dev");
    expect(shortVersion(SHA)).toBe("0123456");
  });
});

test("footer shows version status line", async () => {
  const html = await (await get("/", { VERSION: SHA })).text();
  expect(html).toContain("linecheck · version 0123456");
  expect(await (await get("/", {})).text()).toContain("linecheck · version dev");
});

test("/api/health unchanged", async () => {
  const body = await (await get("/api/health", { VERSION: SHA })).json();
  expect(body).toEqual({ ok: true, app: "linecheck", version: SHA, runtime: "workers" });
});
