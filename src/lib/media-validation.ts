/**
 * Pure upload validation and storage-key helpers for the media (image) API.
 *
 * Kept free of request/bucket code so type, size, signature, filename and
 * per-profile key isolation rules can be unit-tested directly. server.ts uses
 * these for admin image upload/replace.
 */

export const MEDIA_PROFILE_IDS = ["abhishek", "ammu", "bava", "sai"] as const;
export type MediaProfileId = (typeof MEDIA_PROFILE_IDS)[number];

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const IMAGE_TYPES: ReadonlyMap<string, string> = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/avif", ".avif"],
]);

export type MediaCheck =
  { ok: true; extension: string } | { ok: false; status: 413 | 415; error: string };

export function isMediaProfileId(value: unknown): value is MediaProfileId {
  return typeof value === "string" && (MEDIA_PROFILE_IDS as readonly string[]).includes(value);
}

function ascii(bytes: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...bytes.slice(from, to));
}

/** True when the leading bytes match the declared image content type. */
export function hasValidImageSignature(contentType: string, bytes: Uint8Array): boolean {
  switch (contentType) {
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/png":
      return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    case "image/webp":
      return ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";
    case "image/avif": {
      const brand = ascii(bytes, 4, 12);
      return brand.includes("ftypavif") || brand.includes("ftypavis");
    }
    default:
      return false;
  }
}

/** Size, declared type/extension agreement, and magic-byte check. */
export function checkImageUpload(input: {
  name: string;
  type: string;
  size: number;
  head: Uint8Array;
}): MediaCheck {
  if (!Number.isFinite(input.size) || input.size <= 0 || input.size > MAX_IMAGE_BYTES)
    return { ok: false, status: 413, error: "Image must be between 1 byte and 10 MB." };
  const extension = IMAGE_TYPES.get(input.type);
  const nameOk =
    !!extension &&
    (input.type === "image/jpeg"
      ? /\.jpe?g$/i.test(input.name)
      : input.name.toLowerCase().endsWith(extension));
  if (!extension || !nameOk)
    return {
      ok: false,
      status: 415,
      error: "Only JPEG, PNG, WebP and AVIF images with matching extensions are allowed.",
    };
  if (!hasValidImageSignature(input.type, input.head))
    return {
      ok: false,
      status: 415,
      error: "The file signature does not match its declared image type.",
    };
  return { ok: true, extension };
}

/** Strip path components and unsafe characters from a client-supplied filename. */
export function sanitizeMediaFilename(name: string, fallbackExtension: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[^a-zA-Z0-9._ -]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return cleaned || `image${fallbackExtension}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Storage keys come only from a server-generated UUID, never from client input. */
export function mediaStorageKeys(id: string): { privateKey: string; publicKey: string } {
  if (!UUID.test(id)) throw new Error("Invalid media id.");
  return {
    privateKey: `private-admin/images/files/${id}`,
    publicKey: `public/profile-images/${id}`,
  };
}

/** Records for one profile only; a record never leaks across profiles. */
export function recordsForProfile<T extends { profileId: string }>(
  records: readonly T[],
  profileId: string,
): T[] {
  return isMediaProfileId(profileId) ? records.filter((r) => r.profileId === profileId) : [];
}
