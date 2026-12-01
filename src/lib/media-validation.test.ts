import { describe, expect, it } from "vitest";
import {
  MAX_IMAGE_BYTES,
  checkImageUpload,
  hasValidImageSignature,
  isMediaProfileId,
  mediaStorageKeys,
  recordsForProfile,
  sanitizeMediaFilename,
} from "./media-validation";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const webp = new Uint8Array([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")]);
const avif = new Uint8Array([0, 0, 0, 0, ...Buffer.from("ftypavif")]);

describe("checkImageUpload", () => {
  it("accepts valid fixtures of each type", () => {
    const ok = (name: string, type: string, head: Uint8Array) =>
      checkImageUpload({ name, type, size: 10, head }).ok;
    expect(ok("a.png", "image/png", png)).toBe(true);
    expect(ok("a.JPEG", "image/jpeg", jpg)).toBe(true);
    expect(ok("a.webp", "image/webp", webp)).toBe(true);
    expect(ok("a.avif", "image/avif", avif)).toBe(true);
  });
  it("rejects empty and oversize files with 413", () => {
    for (const size of [0, -1, MAX_IMAGE_BYTES + 1, Number.NaN]) {
      const r = checkImageUpload({ name: "a.png", type: "image/png", size, head: png });
      expect(r).toMatchObject({ ok: false, status: 413 });
    }
  });
  it("rejects disallowed types and mismatched extensions with 415", () => {
    for (const [name, type] of [
      ["a.svg", "image/svg+xml"],
      ["a.html", "text/html"],
      ["a.png", "image/jpeg"],
      ["a.png.exe", "image/png"],
    ] as const) {
      expect(checkImageUpload({ name, type, size: 10, head: png })).toMatchObject({
        ok: false,
        status: 415,
      });
    }
  });
  it("rejects a spoofed signature", () => {
    const html = new TextEncoder().encode("<script>alert(1)</script>");
    expect(
      checkImageUpload({ name: "a.png", type: "image/png", size: 10, head: html }),
    ).toMatchObject({ ok: false, status: 415 });
    expect(hasValidImageSignature("image/png", jpg)).toBe(false);
  });
});

describe("sanitizeMediaFilename", () => {
  it("removes traversal and unsafe characters", () => {
    expect(sanitizeMediaFilename("../../etc/passwd.png", ".png")).toBe("passwd.png");
    expect(sanitizeMediaFilename("..\\..\\x.png", ".png")).toBe("x.png");
    expect(sanitizeMediaFilename("a<b>.png", ".png")).toBe("a_b_.png");
    expect(sanitizeMediaFilename(".htaccess", ".png")).toBe("_htaccess");
    expect(sanitizeMediaFilename("", ".png")).toBe("image.png");
    expect(sanitizeMediaFilename("x".repeat(300), ".png").length).toBe(120);
  });
});

describe("mediaStorageKeys", () => {
  it("builds keys from a UUID only", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    expect(mediaStorageKeys(id)).toEqual({
      privateKey: `private-admin/images/files/${id}`,
      publicKey: `public/profile-images/${id}`,
    });
  });
  it("refuses traversal and non-UUID ids", () => {
    for (const bad of ["../x", "a/b", "", "123", "..%2f..%2fetc"]) {
      expect(() => mediaStorageKeys(bad)).toThrow();
    }
  });
});

describe("profile isolation", () => {
  const records = [
    { id: "1", profileId: "abhishek" },
    { id: "2", profileId: "ammu" },
    { id: "3", profileId: "abhishek" },
  ];
  it("returns only the requested profile's records", () => {
    expect(recordsForProfile(records, "ammu").map((r) => r.id)).toEqual(["2"]);
    expect(recordsForProfile(records, "abhishek")).toHaveLength(2);
  });
  it("returns nothing for unknown profiles", () => {
    expect(recordsForProfile(records, "unassigned")).toEqual([]);
    expect(recordsForProfile(records, "__proto__")).toEqual([]);
    expect(isMediaProfileId("sai")).toBe(true);
    expect(isMediaProfileId("root")).toBe(false);
  });
});
