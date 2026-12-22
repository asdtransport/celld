import { describe, expect, test } from "bun:test";
import { names, sec, sha256 } from "./env";

describe("agentmem helpers", () => {
  test("object names are tenant-scoped", () => {
    expect(names.ticket("ltg", "CW-1")).toBe("t:ltg:CW-1");
    expect(names.client("ltg", "contoso")).toBe("c:ltg:contoso");
    expect(names.run("ltg", "r1")).toBe("r:ltg:r1");
    expect(names.ticket("a", "1")).not.toBe(names.ticket("b", "1"));
  });
  test("durations fall back to defaults", () => {
    expect(sec("60", 1)).toBe(60_000);
    expect(sec(undefined, 5)).toBe(5_000);
    expect(sec("nope", 7)).toBe(7_000);
  });
  test("api keys are stored as sha256 hex", async () => {
    expect(await sha256("am_test")).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256("am_test")).toBe(await sha256("am_test"));
  });
});
