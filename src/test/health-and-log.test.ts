// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatLogLine } from "@/lib/log";
import server from "../server";

describe("structured logging", () => {
  it("emits one JSON line with the error chain expanded", () => {
    const line = formatLogLine(
      "error",
      "x.failed",
      { path: "/a", error: new Error("boom") },
      new Date(0),
    );
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({
      ts: "1970-01-01T00:00:00.000Z",
      level: "error",
      event: "x.failed",
      path: "/a",
    });
    expect(parsed.error).toContain("boom");
  });
});

describe("GET /api/health", () => {
  it("is public, reports degraded (503) without storage/config, and leaks no setting names", async () => {
    const res = await (server as { fetch: (r: Request, e?: unknown) => Promise<Response> }).fetch(
      new Request("http://localhost/api/health"),
      {},
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.status).toBe("degraded");
    expect(JSON.stringify(body)).not.toMatch(/PORTFOLIO_|SECRET|PASSWORD/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
