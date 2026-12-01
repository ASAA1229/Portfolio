// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createAdminCookie } from "@/lib/admin-auth";
import type { ContentDocument, ContentOverrides } from "@/lib/cms-content";
import server from "@/server";
import { MemoryR2 } from "./helpers/memory-r2";

const ORIGIN = "https://portfolio.test";
// TEST DATA ONLY: fake credentials and fixture content; no real profile content is used.
const PASSWORD = "correct-horse-battery-staple";
const SECRET = "test-session-secret-with-sufficient-length-0123456789";
const env = (r2: MemoryR2) => ({
  ENVIRONMENT: "production",
  PORTFOLIO_ADMIN_PASSWORD: PASSWORD,
  PORTFOLIO_ADMIN_SESSION_SECRET: SECRET,
  RESUME_BUCKET: r2,
});

async function cookie(secret = SECRET) {
  const value = await createAdminCookie(
    { PORTFOLIO_ADMIN_PASSWORD: PASSWORD, PORTFOLIO_ADMIN_SESSION_SECRET: secret },
    "0",
  );
  return `portfolio_admin_session=${value}`;
}

function call(r2: MemoryR2, method: string, path: string, who?: string, body?: unknown) {
  const headers = new Headers();
  if (who) headers.set("cookie", who);
  if (method !== "GET") {
    headers.set("origin", ORIGIN);
    headers.set("content-type", "application/json");
  }
  return server.fetch(
    new Request(ORIGIN + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env(r2),
    {},
  );
}

const FIXTURE_A: ContentOverrides = { basics: { headline: "TEST-FIXTURE headline A" } };
const FIXTURE_B: ContentOverrides = { basics: { headline: "TEST-FIXTURE headline B" } };

describe("admin-only profile content flow", () => {
  it("rejects public and non-admin callers on every content action", async () => {
    const r2 = new MemoryR2();
    const forged = await cookie("another-secret-that-is-also-long-enough-0123456789");
    for (const who of [undefined, forged, "portfolio_admin_session=garbage"]) {
      for (const action of ["draft", "publish", "rollback", "unpublish", "review"]) {
        const r = await call(r2, "POST", `/api/admin/content/${action}`, who, {
          profileId: "ammu",
          content: FIXTURE_A,
        });
        expect(r.status).toBe(404);
      }
      expect((await call(r2, "GET", "/api/admin/content?profileId=ammu", who)).status).toBe(404);
    }
    // Nothing was written.
    expect((await r2.list({ prefix: "" })).objects).toHaveLength(0);
  });

  it("lets an admin draft and publish, keeping drafts private and profiles isolated", async () => {
    const r2 = new MemoryR2();
    const admin = await cookie();
    const draft = await call(r2, "POST", "/api/admin/content/draft", admin, {
      profileId: "ammu",
      content: FIXTURE_A,
    });
    expect(draft.status).toBe(200);
    const pub = async (id: string) =>
      (
        (await (await call(r2, "GET", `/api/published-content?profileId=${id}`)).json()) as {
          content: ContentOverrides | null;
        }
      ).content;
    expect(await pub("ammu")).toBeNull(); // a draft is not public
    const published = await call(r2, "POST", "/api/admin/content/publish", admin, {
      profileId: "ammu",
    });
    expect(published.status).toBe(200);
    expect(await pub("ammu")).toMatchObject(FIXTURE_A);
    expect(await pub("sai")).toBeNull();

    await call(r2, "POST", "/api/admin/content/draft", admin, {
      profileId: "sai",
      content: FIXTURE_B,
    });
    await call(r2, "POST", "/api/admin/content/publish", admin, { profileId: "sai" });
    expect(await pub("sai")).toMatchObject(FIXTURE_B);
    expect(await pub("ammu")).toMatchObject(FIXTURE_A); // unchanged by sai's edit
    const doc = (await (
      await call(r2, "GET", "/api/admin/content?profileId=bava", admin)
    ).json()) as { document: ContentDocument };
    expect(doc.document.publishedVersion).toBeFalsy();
  });

  it("rejects cross-origin writes and invalid content even for an admin", async () => {
    const r2 = new MemoryR2();
    const admin = await cookie();
    const cross = await server.fetch(
      new Request(ORIGIN + "/api/admin/content/draft", {
        method: "POST",
        headers: { cookie: admin, origin: "https://evil.test", "content-type": "application/json" },
        body: JSON.stringify({ profileId: "ammu", content: FIXTURE_A }),
      }),
      env(r2),
      {},
    );
    expect(cross.status).toBe(404);
    const bad = await call(r2, "POST", "/api/admin/content/draft", admin, {
      profileId: "ammu",
      content: { unknownField: 1 },
    });
    expect(bad.status).toBe(400);
    const unknown = await call(r2, "POST", "/api/admin/content/draft", admin, {
      profileId: "nobody",
    });
    expect(unknown.status).toBe(400);
  });
});
