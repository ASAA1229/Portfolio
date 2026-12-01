// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestAiDraft } from "@/lib/ai-draft";
import server from "@/server";
import { MemoryR2 } from "./helpers/memory-r2";

const ORIGIN = "http://portfolio.test";
// Shape-valid placeholder site key (TEMPORARY / TEST DATA, not a real credential).
const KEY = "jrv_" + "a".repeat(12) + "_" + "B".repeat(43);
const JARVIS = { JARVIS_AI_URL: "https://jarvis.test", JARVIS_AI_KEY: KEY };

function gateway(content: unknown = "A clear, factual headline.", status = 200) {
  return vi.fn(async () => Response.json({ choices: [{ message: { content } }] }, { status }));
}

afterEach(() => vi.unstubAllGlobals());

describe("requestAiDraft", () => {
  const input = {
    profileId: "ammu",
    field: "basics.headline" as const,
    currentText: "old",
    instruction: "shorter",
  };

  it("is NOT_YET_AVAILABLE when the gateway is unconfigured", async () => {
    const fetchImpl = vi.fn();
    expect(await requestAiDraft({}, input, undefined, fetchImpl)).toEqual({
      ok: false,
      code: "NOT_YET_AVAILABLE",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never uses the paid OpenAI fallback", async () => {
    const fetchImpl = vi.fn();
    const result = await requestAiDraft(
      { OPENAI_API_KEY: "sk-test", PORTFOLIO_AI_ALLOW_PAID_FALLBACK: "true" },
      input,
      undefined,
      fetchImpl,
    );
    expect(result).toEqual({ ok: false, code: "NOT_YET_AVAILABLE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("calls the site gateway scoped to the profile and returns trimmed, capped text", async () => {
    const fetchImpl = gateway("  " + "x".repeat(500) + "  ");
    const result = await requestAiDraft(JARVIS, input, "req-12345678", fetchImpl as never);
    expect(result).toEqual({ ok: true, suggestion: "x".repeat(160) });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://jarvis.test/v1/chat/completions");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Jarvis-Profile"]).toBe("ammu");
    expect(headers["Authorization"]).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(init.body as string);
    expect(body.stream).toBe(false);
    expect(body.jarvis_profile).toBe("ammu");
  });

  it.each([
    ["upstream 500", () => gateway("x", 500), "UPSTREAM_ERROR"],
    ["empty text", () => gateway("   "), "EMPTY_RESPONSE"],
    ["non-JSON body", () => vi.fn(async () => new Response("<html>")), "UPSTREAM_ERROR"],
    [
      "network failure",
      () =>
        vi.fn(async () => {
          throw new TypeError("fetch failed");
        }),
      "UNAVAILABLE",
    ],
    [
      "timeout",
      () =>
        vi.fn(async () => {
          throw new DOMException("timed out", "TimeoutError");
        }),
      "TIMEOUT",
    ],
  ])("maps %s to %s", async (_name, make, code) => {
    const result = await requestAiDraft(JARVIS, input, undefined, make() as never);
    expect(result).toEqual({ ok: false, code });
  });
});

describe("POST /api/admin/ai/draft", () => {
  function call(env: unknown, body: unknown, headers: Record<string, string> = {}) {
    return server.fetch(
      new Request(`${ORIGIN}/api/admin/ai/draft`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      env,
      {},
    );
  }
  const admin = (extra: Record<string, string> = {}) => ({
    ENVIRONMENT: "development",
    PORTFOLIO_ADMIN_AUTH_BYPASS: "true",
    RESUME_BUCKET: new MemoryR2(),
    ...extra,
  });
  const valid = {
    profileId: "ammu",
    field: "basics.summary",
    currentText: "Engineer.",
    instruction: "Make it warmer",
  };

  it("hides the route from unauthenticated callers", async () => {
    const res = await call({ RESUME_BUCKET: new MemoryR2(), ...JARVIS }, valid);
    expect(res.status).toBe(404);
  });

  it("rejects cross-origin admin calls", async () => {
    const res = await call(admin(JARVIS), valid, { origin: "https://evil.example" });
    expect(res.status).toBe(404);
  });

  it("returns NOT_YET_AVAILABLE (503) when unconfigured", async () => {
    const res = await call(admin(), valid);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("NOT_YET_AVAILABLE");
  });

  it.each([
    ["unknown profile", { ...valid, profileId: "nobody" }],
    ["non-draftable field", { ...valid, field: "basics.email" }],
    ["missing instruction", { ...valid, instruction: "  " }],
    ["oversized instruction", { ...valid, instruction: "x".repeat(501) }],
    ["oversized current text", { ...valid, currentText: "x".repeat(4001) }],
  ])("validates input: %s", async (_name, body) => {
    const fetchMock = gateway();
    vi.stubGlobal("fetch", fetchMock);
    const res = await call(admin(JARVIS), body);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a suggestion without changing stored content", async () => {
    vi.stubGlobal("fetch", gateway("Warm and capable engineer."));
    const env = admin(JARVIS);
    const res = await call(env, valid);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      suggestion: "Warm and capable engineer.",
      field: "basics.summary",
      applied: false,
    });
    const keys = (await env.RESUME_BUCKET.list({ prefix: "" })).objects.map((o) => o.key);
    // Only the audit trail may be written; no content document is created or modified.
    expect(keys.filter((k) => k.includes("content"))).toEqual([]);
  });

  it("reports gateway failures as 502 and leaves the admin able to continue", async () => {
    vi.stubGlobal("fetch", gateway("x", 503));
    const res = await call(admin(JARVIS), valid);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("UPSTREAM_ERROR");
  });
});
