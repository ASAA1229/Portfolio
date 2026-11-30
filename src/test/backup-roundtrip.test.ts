// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  IMAGE_INDEX_KEY,
  RESUME_INDEX_KEY,
  createBackup,
  restoreBackup,
  validateBackup,
  verifyRestoredBackup,
  type BackupStorage,
} from "@/lib/admin-backup";
import { AUDIT_LOG_KEY } from "@/lib/admin-audit";
import { createLocalDiskBucket } from "@/lib/local-disk-bucket";
import { MemoryR2 } from "./helpers/memory-r2";

// All data below is synthetic test data in memory or a throwaway temp directory.
const RESUME_ID = "resume-aaaa1111";
const IMAGE_ID = "image-bbbb2222";
const resumeBytes = new Uint8Array([37, 80, 68, 70, 1, 2, 3, 250, 251, 252]);
const imageBytes = new Uint8Array(Array.from({ length: 300 }, (_, i) => i % 256));

async function seed(storage: BackupStorage) {
  const json = (value: unknown) => JSON.stringify(value);
  await storage.put(RESUME_INDEX_KEY, json([{ id: RESUME_ID }]));
  await storage.put(IMAGE_INDEX_KEY, json([{ id: IMAGE_ID, status: "approved" }]));
  await storage.put(AUDIT_LOG_KEY, json({ version: 1, entries: [{ action: "test" }] }));
  await storage.put(`private-admin/resumes/files/${RESUME_ID}`, resumeBytes, {
    httpMetadata: { contentType: "application/pdf" },
  });
  await storage.put(`private-admin/images/files/${IMAGE_ID}`, imageBytes, {
    httpMetadata: { contentType: "image/png" },
  });
  await storage.put(`public/profile-images/${IMAGE_ID}`, imageBytes, {
    httpMetadata: { contentType: "image/png" },
  });
}

describe("backup -> restore round trip (temporary data)", () => {
  it("restores content and media into an empty store and verifies integrity", async () => {
    const source = new MemoryR2();
    await seed(source as unknown as BackupStorage);
    const backup = await createBackup(source as unknown as BackupStorage);
    // Survive serialization exactly as an exported file would.
    const validated = await validateBackup(JSON.parse(JSON.stringify(backup)));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const target = new MemoryR2();
    const restored = await restoreBackup(target as unknown as BackupStorage, validated);
    expect(restored.ok).toBe(true);
    const verified = await verifyRestoredBackup(target as unknown as BackupStorage, validated);
    expect(verified).toEqual({ ok: true, checked: 3 + 3 });

    const file = await target.get(`private-admin/resumes/files/${RESUME_ID}`);
    expect(new Uint8Array(await file!.arrayBuffer())).toEqual(resumeBytes);
    expect(file!.httpMetadata?.contentType).toBe("application/pdf");
  });

  it("detects a tampered media file before anything is written", async () => {
    const source = new MemoryR2();
    await seed(source as unknown as BackupStorage);
    const backup = await createBackup(source as unknown as BackupStorage);
    const key = `private-admin/resumes/files/${RESUME_ID}`;
    backup.files![key]!.base64 = btoa("tampered!!");
    backup.files![key]!.size = 10;
    const validated = await validateBackup(backup);
    expect(validated.ok).toBe(false);
  });

  it("verification reports drift when storage changes after restore", async () => {
    const source = new MemoryR2();
    await seed(source as unknown as BackupStorage);
    const validated = await validateBackup(await createBackup(source as unknown as BackupStorage));
    if (!validated.ok) throw new Error("expected valid backup");
    const target = new MemoryR2();
    await restoreBackup(target as unknown as BackupStorage, validated);
    await target.put(`public/profile-images/${IMAGE_ID}`, new Uint8Array([9, 9, 9]));
    await target.delete(AUDIT_LOG_KEY);
    const verified = await verifyRestoredBackup(target as unknown as BackupStorage, validated);
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.mismatches).toHaveLength(2);
  });

  it("round-trips through the local disk bucket in a temp directory", async () => {
    const dirA = await mkdtemp(path.join(os.tmpdir(), "pf-backup-a-"));
    const dirB = await mkdtemp(path.join(os.tmpdir(), "pf-backup-b-"));
    try {
      const a = createLocalDiskBucket(dirA) as unknown as BackupStorage;
      const b = createLocalDiskBucket(dirB) as unknown as BackupStorage;
      await seed(a);
      const validated = await validateBackup(await createBackup(a));
      if (!validated.ok) throw new Error("expected valid backup");
      expect((await restoreBackup(b, validated)).ok).toBe(true);
      expect((await verifyRestoredBackup(b, validated)).ok).toBe(true);
    } finally {
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  });

  it("rolls back a failed restore, leaving previous data intact", async () => {
    const source = new MemoryR2();
    await seed(source as unknown as BackupStorage);
    const validated = await validateBackup(await createBackup(source as unknown as BackupStorage));
    if (!validated.ok) throw new Error("expected valid backup");
    const target = new MemoryR2();
    await target.put(AUDIT_LOG_KEY, JSON.stringify({ version: 1, entries: [{ action: "old" }] }));
    target.hook = (op, key) => {
      if (op === "put" && key === RESUME_INDEX_KEY) throw new Error("injected failure");
    };
    const result = await restoreBackup(target as unknown as BackupStorage, validated);
    expect(result.ok).toBe(false);
    target.hook = null;
    const audit = await target.get(AUDIT_LOG_KEY);
    expect(await audit!.json()).toEqual({ version: 1, entries: [{ action: "old" }] });
    expect(await target.get(RESUME_INDEX_KEY)).toBeNull();
  });
});
