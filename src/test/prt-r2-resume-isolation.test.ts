// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import {
  RESUME_INDEX_KEY,
  createBackup,
  restoreBackup,
  validateBackup,
  type BackupStorage,
} from "@/lib/admin-backup";
import server from "@/server";

/**
 * PRT-T04 (local part): resume upload, download, metadata, deletion and backup/restore against real R2
 * semantics (Miniflare, the engine behind `wrangler dev --local`), plus four-profile isolation of private
 * resources. Hosted Cloudflare R2 is NOT exercised here: it needs owner credentials (NOT_YET_AVAILABLE).
 */
type Bucket = BackupStorage & {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; httpMetadata?: unknown } | null>;
  list(o: { prefix?: string }): Promise<{ objects: { key: string }[] }>;
};

const PROFILES = ["abhishek", "ammu", "bava", "sai"] as const;
const BUCKETS = Array.from({ length: 8 }, (_, i) => `PRT_${i}`);
const PDF = "application/pdf";
const bytesFor = (tag: string) => new TextEncoder().encode(`%PDF-1.4\nresume for ${tag}\n%%EOF`);
const origin = "http://portfolio.test";
let mf: Miniflare;
let next = 0;

async function fresh(): Promise<Bucket> {
  return (await mf.getR2Bucket(BUCKETS[next++]!)) as unknown as Bucket;
}
const env = (bucket: Bucket) => ({
  ENVIRONMENT: "development",
  PORTFOLIO_ADMIN_AUTH_BYPASS: "true",
  RESUME_BUCKET: bucket,
});
const call = (bucket: Bucket, path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== "GET") headers.set("origin", origin);
  return server.fetch(new Request(origin + path, { ...init, headers }), env(bucket), {});
};
async function upload(bucket: Bucket, profileId: string, tag: string) {
  const form = new FormData();
  form.set("profileId", profileId);
  form.set("file", new File([bytesFor(tag)], `${tag}.pdf`, { type: PDF }));
  const response = await call(bucket, "/api/admin/resumes", { method: "POST", body: form });
  expect(response.status).toBe(201);
  return ((await response.json()) as { resume: { id: string; profileId: string } }).resume;
}
const publish = (bucket: Bucket, id: string, profileId: string) =>
  call(bucket, `/api/admin/resumes/${id}/publish`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      profileId,
      displayName: `${profileId} resume`,
      headline: "headline",
      summary: "public summary",
      skills: ["TypeScript"],
      contact: {},
      structuredSections: { experience: [], education: [], projects: [], certifications: [] },
      privateReviewNotes: `private note for ${profileId}`,
    }),
  });

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    compatibilityDate: "2026-01-01",
    r2Buckets: BUCKETS,
    r2Persist: false,
  });
  await mf.ready;
}, 120_000);
afterAll(async () => {
  await mf?.dispose();
});

describe("real R2 (Miniflare): resume upload, download, metadata, deletion", () => {
  it("stores the original privately with metadata, serves it only once published, and removes it on delete", async () => {
    const bucket = await fresh();
    const resume = await upload(bucket, "ammu", "ammu-one");
    const fileKey = `private-admin/resumes/files/${resume.id}`;

    // Stored privately, with the declared content type, never under the public prefix.
    const stored = await bucket.get(fileKey);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytesFor("ammu-one"));
    expect((await bucket.list({ prefix: "public/" })).objects).toEqual([]);

    // Metadata in the private index, never exposing storage keys or notes to visitors.
    const index = (await (
      (await bucket.get(RESUME_INDEX_KEY)) as unknown as { json(): Promise<unknown[]> }
    ).json()) as Array<{ id: string; profileId: string; status: string }>;
    expect(index.find((r) => r.id === resume.id)).toMatchObject({
      profileId: "ammu",
      status: "pending",
    });

    // Permissions: visitors cannot reach it before publishing; admin download works.
    expect((await call(bucket, `/api/published-resumes/${resume.id}`)).status).toBe(404);
    const adminDownload = await call(bucket, `/api/admin/resumes/${resume.id}/download`);
    expect(adminDownload.status).toBe(200);
    expect(new Uint8Array(await adminDownload.arrayBuffer())).toEqual(bytesFor("ammu-one"));

    expect((await publish(bucket, resume.id, "ammu")).status).toBe(200);
    const visitor = await call(bucket, `/api/published-resumes/${resume.id}`);
    expect(visitor.status).toBe(200);
    expect(visitor.headers.get("content-disposition")).toMatch(/^attachment; filename="/);
    expect(visitor.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await visitor.arrayBuffer())).toEqual(bytesFor("ammu-one"));
    const feed = await (await call(bucket, "/api/published-resumes")).text();
    expect(feed).not.toContain("private note for ammu");
    expect(feed).not.toContain("private-admin/");

    // Unpublish closes public access but keeps the private original; delete removes the blob.
    expect(
      (await call(bucket, `/api/admin/resumes/${resume.id}/unpublish`, { method: "POST" })).status,
    ).toBe(200);
    expect((await call(bucket, `/api/published-resumes/${resume.id}`)).status).toBe(404);
    expect(await bucket.get(fileKey)).not.toBeNull();
    expect(
      (await call(bucket, `/api/admin/resumes/${resume.id}`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(await bucket.get(fileKey)).toBeNull();
    expect((await call(bucket, `/api/admin/resumes/${resume.id}/download`)).status).toBe(404);
    expect((await bucket.list({ prefix: "private-admin/recovery/" })).objects).toEqual([]);
  }, 60_000);

  it("backs up and restores resumes (original bytes, index, history) into a second bucket", async () => {
    const source = await fresh();
    const published = await upload(source, "bava", "bava-pub");
    expect((await publish(source, published.id, "bava")).status).toBe(200);
    const pending = await upload(source, "sai", "sai-pending");

    const validated = await validateBackup(JSON.parse(JSON.stringify(await createBackup(source))));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const target = await fresh();
    expect((await restoreBackup(target, validated)).ok).toBe(true);

    for (const resume of [published, pending]) {
      const key = `private-admin/resumes/files/${resume.id}`;
      expect(new Uint8Array(await (await target.get(key))!.arrayBuffer())).toEqual(
        new Uint8Array(await (await source.get(key))!.arrayBuffer()),
      );
    }
    // The restored bucket serves exactly the published one to visitors and keeps the other private.
    expect((await call(target, `/api/published-resumes/${published.id}`)).status).toBe(200);
    expect((await call(target, `/api/published-resumes/${pending.id}`)).status).toBe(404);
  }, 60_000);
});

describe("four-profile isolation of private resources", () => {
  it("a published resume is listed only under its own profile and absent from every other profile's private views", async () => {
    const bucket = await fresh();
    const mine = await upload(bucket, "ammu", "isolation-ammu");
    expect((await publish(bucket, mine.id, "ammu")).status).toBe(200);

    const feed = (await (await call(bucket, "/api/published-resumes")).json()) as {
      resumes: Array<{ id: string; profileId: string }>;
    };
    expect(feed.resumes.filter((r) => r.id === mine.id).map((r) => r.profileId)).toEqual(["ammu"]);

    for (const other of PROFILES.filter((p) => p !== "ammu")) {
      const history = await (
        await call(bucket, `/api/admin/resumes/history?profileId=${other}`)
      ).text();
      expect(history, `history of ${other}`).not.toContain(mine.id);
      const content = await (await call(bucket, `/api/admin/content?profileId=${other}`)).text();
      expect(content, `content of ${other}`).not.toContain("isolation-ammu");
    }
    // Rolling back another profile that has nothing published must not touch this resume.
    const rollback = await call(bucket, "/api/admin/resumes/rollback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: "sai" }),
    });
    expect(rollback.status).toBeGreaterThanOrEqual(400);
    expect((await call(bucket, `/api/published-resumes/${mine.id}`)).status).toBe(200);
  }, 60_000);

  it("content and persona drafts written for one profile are invisible to the other three", async () => {
    const bucket = await fresh();
    const saved = await call(bucket, "/api/admin/content/draft", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profileId: "bava",
        content: { basics: { headline: "PRIVATE-BAVA-DRAFT-MARKER" } },
      }),
    });
    expect(saved.status).toBe(200);
    for (const other of PROFILES.filter((p) => p !== "bava")) {
      const response = await call(bucket, `/api/admin/content?profileId=${other}`);
      expect(await response.text(), `content of ${other}`).not.toContain(
        "PRIVATE-BAVA-DRAFT-MARKER",
      );
      const persona = await call(bucket, `/api/admin/personas?profileId=${other}`);
      expect(await persona.text()).not.toContain("PRIVATE-BAVA-DRAFT-MARKER");
    }
    expect(await (await call(bucket, "/api/published-content")).text()).not.toContain(
      "PRIVATE-BAVA-DRAFT-MARKER",
    );
  }, 60_000);
});
