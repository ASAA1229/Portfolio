// @vitest-environment node
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/api/chat";

type Handler = (input: { request: Request }) => Promise<Response>;
const POST = (Route.options as { server?: { handlers?: { POST?: Handler } } }).server!.handlers!
  .POST!;
vi.mock("@tanstack/react-start/server-entry", () => ({
  default: { fetch: (request: Request) => POST({ request }) },
}));
const { default: server } = await import("@/server");

// TEST DATA ONLY: a syntactically valid but fake site key for the mock gateway.
const JARVIS_KEY = `jrv_0123456789ab_${"T".repeat(43)}`;
type Seen = { headers: IncomingHttpHeaders; body: Record<string, unknown> };

let mock: Server;
let port = 0;
let baseUrl = "";
let seen: Seen[] = [];
let behavior: "ok" | "down503" | "hang" = "ok";

function listen(): Promise<void> {
  return new Promise((resolve) => mock.listen(port, "127.0.0.1", resolve));
}

beforeAll(async () => {
  mock = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
        res.writeHead(404).end();
        return;
      }
      seen.push({ headers: req.headers, body: JSON.parse(raw) });
      if (behavior === "hang") return; // accepts but never answers
      if (behavior === "down503") {
        res
          .writeHead(503, { "content-type": "application/json" })
          .end('{"error":"internal secret detail"}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const text of ["Hello ", "from mock JARVIS"]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await listen();
  port = (mock.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});
afterAll(() => {
  mock.closeAllConnections();
  return new Promise<void>((resolve) => mock.close(() => resolve()));
});
beforeEach(() => {
  seen = [];
  behavior = "ok";
  vi.stubEnv("JARVIS_AI_URL", baseUrl);
  vi.stubEnv("JARVIS_AI_KEY", JARVIS_KEY);
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("PORTFOLIO_AI_ALLOW_PAID_FALLBACK", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function chat(person = "ammu") {
  return server.fetch(
    new Request("https://portfolio.test/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "visitor=private-cookie",
        "cf-connecting-ip": "203.0.113.9",
      },
      body: JSON.stringify({ person, messages: [{ role: "user", content: "What do you do?" }] }),
    }),
    {},
    {},
  );
}

describe("JARVIS gateway against a real local mock server", () => {
  it("streams the answer and sends only the scoped minimum", async () => {
    const response = await chat("ammu");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Hello from mock JARVIS");
    expect(seen).toHaveLength(1);
    const { headers, body } = seen[0]!;
    expect(headers["authorization"]).toBe(`Bearer ${JARVIS_KEY}`);
    expect(headers["x-jarvis-profile"]).toBe("ammu");
    expect(body["jarvis_profile"]).toBe("ammu");
    // Visitor identifiers never reach the gateway.
    expect(headers["cookie"]).toBeUndefined();
    expect(JSON.stringify(headers) + JSON.stringify(body)).not.toMatch(
      /203\.0\.113\.9|private-cookie/,
    );
  });

  it("degrades gracefully when the gateway answers 503", async () => {
    behavior = "down503";
    const response = await chat();
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toMatch(/offline|profile answers/i);
    expect(text).not.toMatch(/internal secret detail/);
  });

  it("degrades gracefully when the gateway is unreachable", async () => {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    try {
      const response = await chat();
      expect(response.status).toBe(502);
      expect(JSON.stringify(await response.json())).toMatch(/could not connect/i);
    } finally {
      await listen();
    }
  });

  it("times out a gateway that accepts the request but never answers", async () => {
    behavior = "hang";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = chat();
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000, interval: 20 });
    await vi.advanceTimersByTimeAsync(46_000);
    const response = await pending;
    expect(response.status).toBe(502);
    expect(JSON.stringify(await response.json())).toMatch(/timed out/i);
  });

  it("never selects a paid provider when JARVIS is unset", async () => {
    vi.stubEnv("JARVIS_AI_URL", "");
    vi.stubEnv("OPENAI_API_KEY", "sk-test-not-real");
    const response = await chat();
    expect(response.status).toBe(503);
    expect(seen).toHaveLength(0);
  });
});
