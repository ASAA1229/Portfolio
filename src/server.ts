import "./lib/error-capture";
import {
  createBackup,
  MAX_BACKUP_BYTES,
  migrateStorage,
  restoreBackup,
  validateBackup,
} from "@/lib/admin-backup";
import {
  appendAdminAudit,
  bumpSessionEpoch,
  describeAdminAction,
  readAuditLog,
  readSessionEpoch,
} from "@/lib/admin-audit";
import {
  contentKey,
  emptyContentDocument,
  isContentDocument,
  isContentProfileId,
  publishContentDraft,
  publishedContent,
  rollbackContent,
  saveContentDraft,
  signOffProfile,
  unpublishContent,
  validateContentOverrides,
  type ContentDocument,
  type ContentProfileId,
  type ProfileReviewItem,
} from "@/lib/cms-content";
import { memoryAdapter, type PutOptions, type StoredObject } from "@/lib/storage-adapter";
import { createLocalDiskBucket } from "@/lib/local-disk-bucket";
import { getPersonPortfolio, getPersonProject } from "@/lib/person-portfolios";
import {
  publishedSeoFor,
  rewriteSeoHead,
  seoTargetForPath,
  type SeoValues,
} from "@/lib/published-seo";
import { getProject } from "@/lib/project-pages";
import { buildRobots, buildSitemap, type PublishedByProfile } from "@/lib/seo";
import { absoluteUrl, configuredSiteUrl } from "@/lib/seo-head";
import { inspectResourceLifecycle } from "@/lib/resource-lifecycle";
import {
  appendHistory,
  emptyHistory,
  historyKey,
  isPublicProfileId,
  isPublishHistory,
  planRollback,
  redactDeletedResume,
  rollbackTargetPublishedAt,
  snapshotOf,
  type ProfileId,
  type PublishHistory,
} from "@/lib/resume-publish-history";
import {
  emptyPersonaDocument,
  isPersonaDocument,
  isPersonaProfileId,
  personaKey,
  publishDraft,
  publishedPersona,
  rollbackTo,
  saveDraft,
  unpublish,
  validatePersonaConfig,
  type PersonaConfig,
  type PersonaDocument,
  type PersonaProfileId,
} from "@/lib/persona";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { extractResumeText } from "./lib/resume-extraction";
import { isAiDraftField, requestAiDraft } from "./lib/ai-draft";
import {
  aiEnvFrom,
  correlationRequestId,
  describeAiProvider,
  resolveAiProvider,
} from "./lib/ai-provider";
import {
  outcomeForChatStatus,
  parseDailyLimit,
  readAiUsage,
  usageDayKey,
  usageTrackerFor,
  AI_USAGE_PROFILES,
  type AiUsageProfile,
} from "./lib/ai-usage";
import { summarizeAiBudget, summarizeProfileStorage } from "./lib/profile-storage";
import { buildServiceManifest, type CheckState } from "./lib/service-manifest";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, checkImageUpload } from "./lib/media-validation";
import { handleAdminSso, type SsoOutcome } from "./lib/admin-sso";
import { passwordLoginAllowed, resolveOidcConfig, ssoOnly } from "./lib/oidc";
import { checkDeploymentConfig } from "./lib/env-check";
import { logEvent } from "./lib/log";
import {
  buildEnvelope,
  classifyAdminEvent,
  enqueueEvent,
  eventsCheck,
  eventsSummary,
  aggregateLoginFailure,
  emissionAllowed,
  flushEvents,
  probeFlushDue,
  resolveEventsConfig,
  type EventsConfig,
} from "./lib/asaa-events";
import {
  resolveChatLimiter,
  resolveLoginLimiter,
  resolveNamedLimiter,
  type LimitDecision,
} from "./lib/login-limiter";
import {
  adminAuthConfigured,
  adminCookieHeader,
  clearAdminCookieHeader,
  createAdminCookie,
  ADMIN_SESSION_SECONDS,
  type AdminIdentity,
  readAdminSession,
  verifyAdminPassword,
} from "./lib/admin-auth";
import {
  recoverPendingStorageTransaction,
  runStorageTransaction,
  storageRecoveryStatus,
  StorageTransactionError,
  type StorageMutation,
} from "./lib/storage-recovery";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// Canonicalize repeatedly so encoded and double-encoded admin separators or
// path segments cannot take a different route through the auth boundary.
function normalizedPath(request: Request): string {
  let pathname = new URL(request.url).pathname;
  for (let pass = 0; pass < 4; pass++) {
    try {
      const decoded = decodeURIComponent(pathname);
      if (decoded === pathname) break;
      pathname = decoded;
    } catch {
      // Fail closed: malformed paths must never reach an unprotected handler.
      return "/__invalid_encoded_path__";
    }
  }
  // Do not pass a still-encoded path to a downstream router with different
  // decoding behavior after the bounded canonicalization passes.
  if (/%[0-9a-f]{2}/i.test(pathname)) return "/__invalid_encoded_path__";
  // Collapse repeated slashes so "/api//admin/x" cannot slip past the admin boundary.
  return (
    pathname
      .toLowerCase()
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/, "") || "/"
  );
}

function isAdminPath(pathname: string): boolean {
  return (
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/api/admin" ||
    pathname.startsWith("/api/admin/")
  );
}

// Private admin pages must never be indexed, even when a crawler reaches them.
function withNoindex(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function privateNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow, noarchive",
    },
  });
}

// Apply a consistent browser-security boundary to every admin page and API
// response, including successful JSON responses and early auth failures.
function withAdminSecurityHeaders(response: Response, requestUrl: string): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store, max-age=0");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  headers.set("referrer-policy", "no-referrer");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("x-frame-options", "DENY");
  // A separate CSP policy composes restrictively with any application CSP.
  headers.append("content-security-policy", "frame-ancestors 'none'");
  if (new URL(requestUrl).protocol === "https:") {
    headers.set("strict-transport-security", "max-age=31536000");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Baseline browser-security headers for public responses (the admin boundary adds stricter ones).
// The CSP carries only directives that cannot break the app (no script-src), so it limits framing,
// plugin content, base-tag injection and form posting without changing rendering.
function withPublicSecurityHeaders(response: Response, requestUrl: string): Response {
  if ((response.headers.get("cache-control") ?? "").toLowerCase().includes("immutable")) {
    return response;
  }
  const headers = new Headers(response.headers);
  const setDefault = (name: string, value: string) => {
    if (!headers.has(name)) headers.set(name, value);
  };
  setDefault("x-content-type-options", "nosniff");
  setDefault("referrer-policy", "strict-origin-when-cross-origin");
  setDefault("permissions-policy", "camera=(), microphone=(), geolocation=()");
  setDefault("x-frame-options", "SAMEORIGIN");
  setDefault(
    "content-security-policy",
    "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'",
  );
  if (new URL(requestUrl).protocol === "https:") {
    setDefault("strict-transport-security", "max-age=31536000");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Short public caching for published (already-approved) content. Unpublishing or
// replacing takes effect within this window; private/admin responses stay no-store.
const PUBLIC_FEED_CACHE = "public, max-age=0, must-revalidate";
const PUBLIC_IMAGE_CACHE = "public, max-age=0, must-revalidate";

function jsonResponse(body: unknown, status: number, headers?: HeadersInit): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...Object.fromEntries(new Headers(headers)),
    },
  });
}

function localAbortSignal(source: AbortSignal): AbortSignal {
  // Recreate the signal in this runtime. Request objects can cross adapter/runtime
  // boundaries (for example, the Node SSR adapter); passing a foreign AbortSignal
  // directly to Node's Request constructor can fail its private-slot brand checks.
  const controller = new AbortController();
  if (source.aborted) controller.abort();
  else source.addEventListener("abort", () => controller.abort(), { once: true });
  return controller.signal;
}

/**
 * Rebuild a request from standard fields rather than passing a possibly foreign
 * Request object to another runtime's constructor. Preserve the body stream,
 * cancellation and Cloudflare runtime bindings.
 */
export function requestWithHeaders(request: Request, headers: Headers): Request {
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: request.redirect,
    signal: localAbortSignal(request.signal),
  };
  if (request.body && request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    init.duplex = "half";
  }
  const rebuilt = new Request(request.url, init);
  const runtime = (request as unknown as { runtime?: unknown }).runtime;
  if (runtime !== undefined) {
    (rebuilt as unknown as { runtime?: unknown }).runtime = runtime;
  }
  return rebuilt;
}

export async function limitRequestBody(
  request: Request,
  maxBytes: number,
): Promise<Request | Response> {
  // Snapshot request metadata before consuming the body. Some runtimes (srvx on
  // Node, used by `vite dev`/preview) build the underlying Request lazily on the
  // first access to properties such as `redirect`; doing that after the stream
  // was read throws "Response body object should not be disturbed or locked".
  const { url, method, redirect, signal } = request;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength)) return jsonResponse({ error: "Invalid content length." }, 400);
    const declaredLength = Number(rawLength);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
      return jsonResponse({ error: "Request body exceeds the allowed size." }, 413);
    }
  }
  if (!request.body) return request;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return jsonResponse({ error: "Request body exceeds the allowed size." }, 413);
      }
      chunks.push(value);
    }
  } catch {
    return jsonResponse({ error: "Could not read request body." }, 400);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // Carry the abort signal over so a visitor disconnect still cancels upstream work.
  return new Request(url, { method, headers, body, redirect, signal: localAbortSignal(signal) });
}

function adminAuthBypassed(env: unknown): boolean {
  // Local Vite development is detected using Vite's compile-time DEV/MODE
  // flags below. Worker/preview requests use explicit runtime bindings.
  const bindings = env as
    | {
        PORTFOLIO_ADMIN_AUTH_BYPASS?: unknown;
        ENVIRONMENT?: unknown;
      }
    | undefined;

  const runtimeBypass =
    import.meta.env.PROD !== true &&
    bindings?.PORTFOLIO_ADMIN_AUTH_BYPASS === "true" &&
    bindings?.ENVIRONMENT === "development";

  // Vite replaces these at bundle time, which is more reliable than process.env
  // in the Cloudflare/TanStack server runtime. import.meta.env.DEV alone is not
  // enough: `vite build --mode development` also sets it. The marker is defined
  // only by the local `vite dev` server (see vite.config.ts).
  const localDevBypass =
    typeof __PORTFOLIO_VITE_DEV_SERVER__ !== "undefined" &&
    __PORTFOLIO_VITE_DEV_SERVER__ === true &&
    import.meta.env.DEV === true &&
    import.meta.env.MODE === "development";

  return runtimeBypass || localDevBypass;
}

/**
 * A verified session is acceptable unless SSO-only mode is on (SSO configured and the password form
 * disabled), in which case identity-less (password/legacy) cookies are rejected.
 */
function sessionAcceptable(
  session: { identity: AdminIdentity | null } | null,
  env: unknown,
): boolean {
  if (!session) return false;
  return session.identity !== null || !ssoOnly(env);
}

async function isAdminAuthorized(request: Request, env: unknown): Promise<boolean> {
  if (adminAuthBypassed(env)) return true;
  // Missing/unavailable storage must not silently fall back to epoch 0, which
  // could revive a cookie invalidated by "log out everywhere".
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return false;
  try {
    const epoch = await readSessionEpoch(bucket);
    return sessionAcceptable(await readAdminSession(request, env, epoch), env);
  } catch {
    return false;
  }
}

/** Who is acting: SSO identity, the legacy password admin, or the local development bypass. */
/** `actor` is the stable key (SSO subject); `label` is a display name only. */
type AdminActor = { actor: string; label?: string };

async function resolveAdminActor(request: Request, env: unknown): Promise<AdminActor | null> {
  if (adminAuthBypassed(env)) return { actor: "local-dev" };
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return null;
  try {
    const session = await readAdminSession(request, env, await readSessionEpoch(bucket));
    if (!session || !sessionAcceptable(session, env)) return null;
    return session.identity
      ? { actor: session.identity.sub, label: session.identity.username }
      : { actor: "password-admin" };
  } catch {
    return null;
  }
}

/** SSO callback results, keyed by the response object so fetch() can audit and report them. */
const ssoOutcomes = new WeakMap<Response, SsoOutcome>();

async function handleAdminAuth(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  const sso = await handleAdminSso(request, {
    path,
    env,
    limiter: (name, options, memoryOnly) =>
      resolveNamedLimiter(env, resolvePrivateBucket(env), name, options, memoryOnly),
    readEpoch: async () => {
      const bucket = resolvePrivateBucket(env);
      return bucket ? await readSessionEpoch(bucket) : null;
    },
    notFound: privateNotFound,
    json: jsonResponse,
  });
  if (sso) {
    if (sso.outcome) ssoOutcomes.set(sso.response, sso.outcome);
    return sso.response;
  }
  if (path === "/api/admin/login" && request.method === "POST") {
    if (!passwordLoginAllowed(env)) {
      return jsonResponse({ error: "Password sign-in is disabled. Use ASAA SSO." }, 403);
    }
    const boundedRequest = await limitRequestBody(request, 4 * 1024);
    if (boundedRequest instanceof Response) return boundedRequest;
    request = boundedRequest;
    if (!adminAuthConfigured(env)) {
      console.error("Admin authentication is disabled: required server secrets are missing.");
      return jsonResponse({ error: "Admin authentication is not configured." }, 503);
    }
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();

    // Only trust the platform-provided client address. X-Forwarded-For is
    // caller-controlled unless a trusted proxy explicitly sanitizes it, so
    // accepting it here would let clients rotate spoofed identities to bypass
    // the per-client login throttle.
    const clientKey = (request.headers.get("cf-connecting-ip") ?? "unknown").slice(0, 128);
    // Shared limiter (KV, else the private R2 bucket, else per-process): a second isolate
    // or region sees the same failed-attempt count.
    const limiterBucket = resolvePrivateBucket(env);
    const limiter = resolveLoginLimiter(env, limiterBucket);
    let decision: LimitDecision;
    try {
      decision = await limiter.check(clientKey);
    } catch {
      // A throttle that cannot be consulted must not become a bypass.
      return jsonResponse({ error: "Login is temporarily unavailable." }, 503, {
        "retry-after": "30",
      });
    }
    if (!decision.allowed) {
      return jsonResponse({ error: "Too many attempts. Try again in 15 minutes." }, 429, {
        "retry-after": String(decision.retryAfterSeconds),
      });
    }

    const payload = (await request.json().catch(() => null)) as { password?: unknown } | null;
    const password = typeof payload?.password === "string" ? payload.password : "";
    const valid =
      password.length > 0 && password.length <= 1024 && (await verifyAdminPassword(password, env));
    if (!valid) {
      try {
        const after = await limiter.recordFailure(clientKey);
        if (!after.allowed && after.saturated) {
          return jsonResponse({ error: "Too many login attempts. Try again shortly." }, 429, {
            "retry-after": String(after.retryAfterSeconds),
          });
        }
      } catch (error) {
        console.error("Login throttle could not record a failed attempt.", error);
      }
      return jsonResponse({ error: "Invalid credentials." }, 401);
    }

    await limiter.reset(clientKey).catch(() => undefined);
    const authBucket = resolvePrivateBucket(env);
    if (!authBucket) return jsonResponse({ error: "Admin session storage is unavailable." }, 503);
    let epoch: string;
    try {
      epoch = await readSessionEpoch(authBucket);
    } catch {
      return jsonResponse({ error: "Admin session storage is unavailable." }, 503);
    }
    const cookie = await createAdminCookie(env, epoch);
    if (!cookie) return jsonResponse({ error: "Admin authentication is not configured." }, 503);
    return jsonResponse({ ok: true }, 200, {
      "set-cookie": adminCookieHeader(cookie, new URL(request.url).protocol === "https:"),
    });
  }

  if (path === "/api/admin/logout" && request.method === "POST") {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
    if (!(await isAdminAuthorized(request, env))) return privateNotFound();
    return jsonResponse({ ok: true }, 200, {
      "set-cookie": clearAdminCookieHeader(new URL(request.url).protocol === "https:"),
    });
  }

  if (path === "/api/admin/logout-all" && request.method === "POST") {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
    if (!(await isAdminAuthorized(request, env))) return privateNotFound();
    const bucket = resolvePrivateBucket(env);
    if (!bucket) return bucketNotConfigured();
    try {
      await bumpSessionEpoch(bucket);
    } catch (error) {
      return storageFailure(error, "end all admin sessions");
    }
    return jsonResponse({ ok: true, endedAllSessions: true }, 200, {
      "set-cookie": clearAdminCookieHeader(new URL(request.url).protocol === "https:"),
    });
  }

  if (path === "/api/admin/session" && request.method === "GET") {
    if (!(await isAdminAuthorized(request, env))) return privateNotFound();
    return jsonResponse({ authenticated: true }, 200);
  }

  if (path === "/api/admin/session/renew" && request.method === "POST") {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
    if (!(await isAdminAuthorized(request, env))) return privateNotFound();
    const bucket = resolvePrivateBucket(env);
    if (!bucket) return jsonResponse({ error: "Admin session storage is unavailable." }, 503);
    try {
      const epoch = await readSessionEpoch(bucket);
      const current = adminAuthBypassed(env) ? null : await readAdminSession(request, env, epoch);
      // Every session has an absolute lifetime from the original sign-in: renewal never extends it.
      if (
        current &&
        current.issuedAt !== null &&
        current.issuedAt + ADMIN_SESSION_SECONDS <= Math.floor(Date.now() / 1000)
      ) {
        return jsonResponse(
          { error: "This session reached its maximum lifetime. Sign in again." },
          401,
          { "set-cookie": clearAdminCookieHeader(new URL(request.url).protocol === "https:") },
        );
      }
      const cookie = await createAdminCookie(
        env,
        epoch,
        current?.identity ?? undefined,
        current?.issuedAt ?? undefined,
      );
      if (!cookie) return jsonResponse({ error: "Admin authentication is not configured." }, 503);
      return jsonResponse({ ok: true }, 200, {
        "set-cookie": adminCookieHeader(cookie, new URL(request.url).protocol === "https:"),
      });
    } catch {
      return jsonResponse({ error: "Admin session storage is unavailable." }, 503);
    }
  }

  if (path === "/api/admin/audit" && request.method === "GET") {
    if (!(await isAdminAuthorized(request, env))) return privateNotFound();
    const bucket = resolvePrivateBucket(env);
    if (!bucket) return bucketNotConfigured();
    try {
      const log = await readAuditLog(bucket);
      return jsonResponse(
        { startedAt: log.startedAt, entries: [...log.entries].reverse().slice(0, 500) },
        200,
      );
    } catch (error) {
      return storageFailure(error, "read the admin audit log");
    }
  }

  return null;
}

type StructuredResumeEntry = {
  title?: string;
  organization?: string;
  role?: string;
  location?: string;
  startDate?: string;
  endDate?: string;
  description?: string;
  technologies?: string[];
  url?: string;
  credentialId?: string;
  grade?: string;
};

type ResumeRecord = {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  uploadedAt: string;
  status: "pending" | "approved";
  profileId?: "abhishek" | "ammu" | "bava" | "sai" | "unassigned" | undefined;
  displayName: string;
  headline: string;
  summary: string;
  skills: string[];
  contact?: { email?: string; phone?: string; linkedin?: string; github?: string } | undefined;
  structuredSections?:
    | {
        experience: (string | StructuredResumeEntry)[];
        education: (string | StructuredResumeEntry)[];
        projects: (string | StructuredResumeEntry)[];
        certifications: (string | StructuredResumeEntry)[];
      }
    | undefined;
  privateReviewNotes?: string | undefined;
};

type PrivateBucket = {
  get(key: string): Promise<StoredObject | null>;
  put(
    key: string,
    value: ArrayBuffer | string | Uint8Array,
    options?: PutOptions,
  ): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

class ConcurrentModificationError extends Error {
  constructor() {
    super("This document was changed by another session. Reload it and apply your edit again.");
    this.name = "ConcurrentModificationError";
  }
}

/**
 * Optimistic concurrency for read-modify-write documents: the write only succeeds when the
 * object is still at the etag that was read (or is still absent). R2 resolves null when the
 * precondition fails; providers that ignore preconditions simply write.
 */
async function putIfUnchanged(
  bucket: PrivateBucket,
  key: string,
  body: string,
  etag: string | undefined,
): Promise<void> {
  const result = await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
  });
  if (result === null) throw new ConcurrentModificationError();
}

type AdminEnv = {
  RESUME_BUCKET?: PrivateBucket;
};

/**
 * Local-only object storage keeps admin content workflows usable under Vite.
 * It is intentionally process-memory-only; deployed environments must bind R2.
 */
let localDevelopmentBucket: PrivateBucket | undefined;
let e2eMemoryBucket: PrivateBucket | undefined;

/**
 * In `vite dev` (no R2 binding) admin uploads are stored on the local disk so they
 * survive dev-server restarts: PORTFOLIO_LOCAL_STORAGE_DIR, default `.local-storage/`
 * (git-ignored). Deployed environments must bind the RESUME_BUCKET R2 bucket.
 */
function localDiskAllowed(): boolean {
  return (
    import.meta.env.DEV === true &&
    typeof __PORTFOLIO_VITE_DEV_SERVER__ !== "undefined" &&
    __PORTFOLIO_VITE_DEV_SERVER__ === true
  );
}

function resolvePrivateBucket(env: unknown): PrivateBucket | undefined {
  const configured = (env as AdminEnv | undefined)?.RESUME_BUCKET;
  if (configured) return configured;
  // Browser E2E runs (e2e/, `npm run test:e2e`) serve the production build under Node, where no R2
  // binding exists. Both flags must be set explicitly, so a deployment (which never sets
  // ENVIRONMENT=test) cannot fall into non-durable storage by accident. Admin authentication stays
  // fully enforced; only the storage backend differs.
  if (
    typeof process !== "undefined" &&
    process.env["ENVIRONMENT"] === "test" &&
    process.env["PORTFOLIO_E2E_STORAGE"] === "memory"
  ) {
    e2eMemoryBucket ??= memoryAdapter();
    return e2eMemoryBucket;
  }
  // The disk-backed bucket exists only for the local `vite dev` server. Builds,
  // previews and test runners (where import.meta.env.DEV is also true) must bind
  // storage explicitly so missing storage fails closed instead of writing to disk.
  if (!localDiskAllowed()) return undefined;
  localDevelopmentBucket ??= createLocalDiskBucket(
    process.env["PORTFOLIO_LOCAL_STORAGE_DIR"] || ".local-storage",
  );
  return localDevelopmentBucket;
}

function isLocalDevelopmentBucket(bucket: PrivateBucket): boolean {
  return bucket === localDevelopmentBucket;
}

const RESUME_INDEX_KEY = "private-admin/resumes/index.json";
const MAX_RESUME_BYTES = 10 * 1024 * 1024;
const ALLOWED_RESUME_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

function isValidPublicContact(value: unknown): value is NonNullable<ResumeRecord["contact"]> {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const contact = value as Record<string, unknown>;
  if (Object.keys(contact).some((key) => !["email", "phone", "linkedin", "github"].includes(key)))
    return false;
  for (const key of ["email", "phone", "linkedin", "github"] as const) {
    const item = contact[key];
    if (item !== undefined && (typeof item !== "string" || item.length > 320)) return false;
    if (typeof item === "string" && (item.includes("\n") || item.includes("\r"))) return false;
  }
  if (
    typeof contact["email"] === "string" &&
    contact["email"] &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact["email"])
  )
    return false;
  if (
    typeof contact["linkedin"] === "string" &&
    contact["linkedin"] &&
    !/^https:\/\//i.test(contact["linkedin"])
  )
    return false;
  if (
    typeof contact["github"] === "string" &&
    contact["github"] &&
    !/^https:\/\//i.test(contact["github"])
  )
    return false;
  return true;
}

function isValidStructuredEntry(value: unknown): boolean {
  if (typeof value === "string") return value.length <= 2000;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const allowed = [
    "title",
    "organization",
    "role",
    "location",
    "startDate",
    "endDate",
    "description",
    "technologies",
    "url",
    "credentialId",
    "grade",
  ];
  if (Object.keys(entry).some((key) => !allowed.includes(key))) return false;
  for (const key of [
    "title",
    "organization",
    "role",
    "location",
    "startDate",
    "endDate",
    "description",
    "url",
    "credentialId",
    "grade",
  ]) {
    if (
      entry[key] !== undefined &&
      (typeof entry[key] !== "string" ||
        String(entry[key]).length > (key === "description" ? 2000 : 320))
    )
      return false;
  }
  if (
    entry["technologies"] !== undefined &&
    (!Array.isArray(entry["technologies"]) ||
      entry["technologies"].length > 30 ||
      entry["technologies"].some((item) => typeof item !== "string" || item.length > 80))
  )
    return false;
  if (typeof entry["url"] === "string" && entry["url"] && !/^https:\/\//i.test(entry["url"]))
    return false;
  return true;
}

function isValidStructuredSections(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const sections = value as Record<string, unknown>;
  const names = ["experience", "education", "projects", "certifications"];
  return (
    Object.keys(sections).every((key) => names.includes(key)) &&
    names.every(
      (name) =>
        sections[name] === undefined ||
        (Array.isArray(sections[name]) &&
          (sections[name] as unknown[]).length <= 40 &&
          (sections[name] as unknown[]).every(isValidStructuredEntry)),
    )
  );
}

function sanitizeStructuredEntry(
  value: string | StructuredResumeEntry,
  maxLength: number,
): string | StructuredResumeEntry {
  if (typeof value === "string") return value.trim().slice(0, maxLength);
  const result: StructuredResumeEntry = {};
  for (const key of [
    "title",
    "organization",
    "role",
    "location",
    "startDate",
    "endDate",
    "description",
    "url",
    "credentialId",
    "grade",
  ] as const) {
    const item = value[key];
    if (typeof item === "string")
      result[key] = item.trim().slice(0, key === "description" ? 2000 : 320);
  }
  if (Array.isArray(value.technologies))
    result.technologies = value.technologies
      .slice(0, 30)
      .filter((item) => typeof item === "string")
      .map((item) => item.trim().slice(0, 80));
  if (result.url && !/^https:\/\//i.test(result.url)) delete result.url;
  return result;
}

function isResumeRecord(value: unknown): value is ResumeRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<ResumeRecord>;
  const validProfiles = ["abhishek", "ammu", "bava", "sai", "unassigned"];
  const sections = record.structuredSections;
  return (
    typeof record.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.id) &&
    typeof record.filename === "string" &&
    record.filename.length > 0 &&
    record.filename.length <= 120 &&
    ALLOWED_RESUME_TYPES.has(String(record.contentType)) &&
    Number.isSafeInteger(record.size) &&
    Number(record.size) > 0 &&
    Number(record.size) <= MAX_RESUME_BYTES &&
    typeof record.uploadedAt === "string" &&
    Number.isFinite(Date.parse(record.uploadedAt)) &&
    (record.status === "pending" || record.status === "approved") &&
    (record.profileId === undefined || validProfiles.includes(record.profileId)) &&
    typeof record.displayName === "string" &&
    typeof record.headline === "string" &&
    typeof record.summary === "string" &&
    Array.isArray(record.skills) &&
    isValidPublicContact(record.contact) &&
    record.skills.every((skill) => typeof skill === "string") &&
    (record.privateReviewNotes === undefined || typeof record.privateReviewNotes === "string") &&
    isValidStructuredSections(sections)
  );
}

async function readResumeIndex(bucket: PrivateBucket): Promise<ResumeRecord[]> {
  const object = await bucket.get(RESUME_INDEX_KEY);
  if (!object) return [];
  const value = await object.json<unknown>();
  if (!Array.isArray(value) || !value.every(isResumeRecord)) {
    throw new Error("Stored resume index failed integrity validation.");
  }
  const ids = new Set(value.map((record) => record.id));
  if (ids.size !== value.length) {
    throw new Error("Stored resume index contains duplicate record IDs.");
  }
  return value;
}

function serializePublishedResumeFeed(records: ResumeRecord[]): string {
  const publicResumes = records
    .filter(
      (item) => item.status === "approved" && !!item.profileId && item.profileId !== "unassigned",
    )
    .map(
      ({
        id,
        profileId,
        displayName,
        headline,
        summary,
        skills,
        contact,
        structuredSections,
        uploadedAt,
      }) => ({
        id,
        uploadedAt,
        profileId,
        displayName,
        headline,
        summary,
        skills,
        contact: contact ?? {},
        structuredSections: structuredSections ?? {
          experience: [],
          education: [],
          projects: [],
          certifications: [],
        },
      }),
    );
  return JSON.stringify({
    updatedAt: new Date().toISOString(),
    resumes: publicResumes,
  });
}

async function writePublishedResumeFeed(
  bucket: PrivateBucket,
  records: ResumeRecord[],
): Promise<void> {
  await bucket.put("public/approved-resumes.json", serializePublishedResumeFeed(records), {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
      cacheControl: "no-store",
    },
  } as { httpMetadata?: { contentType?: string; cacheControl?: string } });
}

async function readPublishHistory(
  bucket: PrivateBucket,
  profileId: ProfileId,
): Promise<PublishHistory> {
  const object = await bucket.get(historyKey(profileId));
  if (!object) return emptyHistory(profileId);
  const value = await object.json<unknown>();
  if (!isPublishHistory(value, profileId)) {
    throw new Error("Stored publish history failed integrity validation.");
  }
  return value;
}

/**
 * Persist a resume state change through the durable journal. The private index,
 * public feed, publish history and any extra file mutation are snapshotted before
 * writes begin, so interrupted/ambiguous operations can be replayed safely.
 */
async function commitResumeState(
  bucket: PrivateBucket,
  _before: ResumeRecord[],
  after: ResumeRecord[],
  history?: { before: PublishHistory; after: PublishHistory },
  additionalMutations: StorageMutation[] = [],
): Promise<void> {
  const mutations = [
    {
      key: RESUME_INDEX_KEY,
      operation: "put" as const,
      value: JSON.stringify(after),
      contentType: "application/json; charset=utf-8",
    },
    {
      key: "public/approved-resumes.json",
      operation: "put" as const,
      value: serializePublishedResumeFeed(after),
      contentType: "application/json; charset=utf-8",
    },
    ...(history
      ? [
          {
            key: historyKey(history.after.profileId),
            operation: "put" as const,
            value: JSON.stringify(history.after),
            contentType: "application/json; charset=utf-8",
          },
        ]
      : []),
    ...additionalMutations,
  ];
  await runStorageTransaction(bucket, mutations);
}

function storageFailure(error: unknown, operation: string): Response {
  const restored = error instanceof StorageTransactionError ? error.restored : false;
  console.error(`Resume ${operation} failed while writing storage.`, error);
  return jsonResponse(
    {
      error: restored
        ? `The ${operation} could not be saved. Nothing was changed; please retry.`
        : `The ${operation} failed part-way and could not be fully reverted. Refresh and review the published state before retrying.`,
      code: "RESUME_STORAGE_COMMIT_FAILED",
      restored,
      ...(import.meta.env.DEV === true
        ? { detail: error instanceof Error ? error.message : "Unknown storage error." }
        : {}),
    },
    500,
  );
}

function imageStorageFailure(error: unknown, operation: string): Response {
  const restored = error instanceof StorageTransactionError ? error.restored : false;
  console.error(`Portfolio image ${operation} failed while writing storage.`, error);
  return jsonResponse(
    {
      error: restored
        ? `The image ${operation} could not be saved. Nothing was changed; please retry.`
        : `The image ${operation} failed part-way and could not be fully reverted. Refresh and review the published state before retrying.`,
      code: "IMAGE_STORAGE_COMMIT_FAILED",
      restored,
      ...(import.meta.env.DEV === true
        ? { detail: error instanceof Error ? error.message : "Unknown storage error." }
        : {}),
    },
    500,
  );
}

function bucketNotConfigured(): Response {
  return jsonResponse(
    {
      error:
        "Private content storage is unavailable. Configure the RESUME_BUCKET binding for persistent storage.",
    },
    503,
  );
}

async function handleResumeApi(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  if (
    !path.startsWith("/api/admin/resumes") &&
    path !== "/api/admin/resources/consistency" &&
    path !== "/api/published-resumes" &&
    !path.startsWith("/api/published-resumes/")
  )
    return null;
  if (path === "/api/published-resumes" && request.method === "GET") {
    const publicBucket = resolvePrivateBucket(env);
    if (!publicBucket) return jsonResponse({ updatedAt: null, resumes: [] }, 200);
    const published = await publicBucket.get("public/approved-resumes.json");
    return published
      ? new Response(await published.arrayBuffer(), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": PUBLIC_FEED_CACHE,
            "x-content-type-options": "nosniff",
          },
        })
      : jsonResponse({ updatedAt: null, resumes: [] }, 200);
  }
  const publishedResumeFile = path.match(/^\/api\/published-resumes\/([a-f0-9-]{36})$/);
  if (publishedResumeFile && request.method === "GET") {
    const publicBucket = resolvePrivateBucket(env);
    if (!publicBucket) return privateNotFound();
    const records = await readResumeIndex(publicBucket);
    const record = records.find(
      (item) =>
        item.id === publishedResumeFile[1] &&
        item.status === "approved" &&
        isPublicProfileId(item.profileId),
    );
    if (!record) return privateNotFound();
    const object = await publicBucket.get(`private-admin/resumes/files/${record.id}`);
    if (!object) return privateNotFound();
    const safeFilename = record.filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "resume";
    return new Response(await object.arrayBuffer(), {
      headers: {
        "content-type": record.contentType,
        "content-disposition": `attachment; filename="${safeFilename}"`,
        "cache-control": PUBLIC_FEED_CACHE,
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  if (["POST", "DELETE", "PUT", "PATCH"].includes(request.method)) {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
  }
  if (path === "/api/admin/resumes" && request.method === "POST") {
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (contentLength > MAX_RESUME_BYTES + 1024 * 1024) {
      return jsonResponse({ error: "Upload exceeds the 10 MB limit." }, 413);
    }
  }
  if (path === "/api/admin/resumes" && request.method === "POST") {
    const boundedRequest = await limitRequestBody(request, MAX_RESUME_BYTES + 1024 * 1024);
    if (boundedRequest instanceof Response) return boundedRequest;
    request = boundedRequest;
  }
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return bucketNotConfigured();

  if (path === "/api/admin/resources/consistency" && request.method === "GET") {
    try {
      const resumes = await readResumeIndex(bucket);
      const feedObject = await bucket.get("public/approved-resumes.json");
      const feedValue = feedObject
        ? await feedObject.json<unknown>().catch(() => null)
        : { resumes: [] };
      const feedIds =
        feedValue &&
        typeof feedValue === "object" &&
        !Array.isArray(feedValue) &&
        Array.isArray((feedValue as { resumes?: unknown }).resumes) &&
        (feedValue as { resumes: unknown[] }).resumes.every(
          (item) =>
            !!item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string",
        )
          ? (feedValue as { resumes: { id: string }[] }).resumes.map((item) => item.id)
          : null;
      const images = await readImageIndex(bucket);
      const [resumeFiles, imageFiles, publicImages, supersededImages] = await Promise.all([
        listBucketKeys(bucket, "private-admin/resumes/files/"),
        listBucketKeys(bucket, "private-admin/images/files/"),
        listBucketKeys(bucket, "public/profile-images/"),
        listBucketKeys(bucket, "private-admin/images/superseded/"),
      ]);
      const ids = (keys: string[], prefix: string) =>
        keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
      return jsonResponse(
        inspectResourceLifecycle({
          resumes,
          resumeFeedIds: feedIds,
          resumePrivateFileIds: ids(resumeFiles, "private-admin/resumes/files/"),
          images,
          imagePrivateFileIds: ids(imageFiles, "private-admin/images/files/"),
          imagePublicFileIds: ids(publicImages, "public/profile-images/"),
          supersededImageKeys: supersededImages,
        }),
        200,
      );
    } catch (error) {
      console.error("Portfolio resource lifecycle inspection failed.", error);
      return jsonResponse(
        {
          error:
            "Resource integrity could not be inspected. Check storage availability and index integrity.",
        },
        503,
      );
    }
  }

  // Owner-only recovery: remove stored resume originals that no index record references (for
  // example bytes left behind by an interrupted upload). Indexed resumes are never touched.
  if (path === "/api/admin/resumes/cleanup" && request.method === "POST") {
    let removed = 0;
    try {
      const ids = new Set((await readResumeIndex(bucket)).map((item) => item.id));
      const prefix = "private-admin/resumes/files/";
      for (const key of await listBucketKeys(bucket, prefix)) {
        if (!ids.has(key.slice(prefix.length))) {
          await bucket.delete(key);
          removed += 1;
        }
      }
    } catch (error) {
      return storageFailure(error, "clean up");
    }
    return jsonResponse({ removed }, 200);
  }

  if (path === "/api/admin/resumes" && request.method === "GET") {
    return jsonResponse({ resumes: await readResumeIndex(bucket) }, 200);
  }

  if (path === "/api/admin/resumes" && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const file = form?.get("file") ?? null;
    const requestedProfile = form?.get("profileId");
    if (!isUploadedResumeFile(file))
      return jsonResponse({ error: "Choose a PDF or DOCX resume." }, 400);
    if (
      typeof requestedProfile !== "string" ||
      !["abhishek", "ammu", "bava", "sai", "unassigned"].includes(requestedProfile)
    ) {
      return jsonResponse({ error: "Choose a valid profile assignment." }, 400);
    }
    const type =
      file.type ||
      (file.name.toLowerCase().endsWith(".pdf")
        ? "application/pdf"
        : file.name.toLowerCase().endsWith(".docx")
          ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          : "");
    if (!ALLOWED_RESUME_TYPES.has(type))
      return jsonResponse({ error: "Only PDF and DOCX files are allowed." }, 415);
    if (file.size <= 0 || file.size > MAX_RESUME_BYTES)
      return jsonResponse({ error: "File must be between 1 byte and 10 MB." }, 413);

    // Validate the extension and file signature rather than trusting client MIME metadata alone.
    const lowerName = file.name.toLowerCase();
    const isPdf = type === "application/pdf";
    const isDocx =
      type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if ((isPdf && !lowerName.endsWith(".pdf")) || (isDocx && !lowerName.endsWith(".docx"))) {
      return jsonResponse(
        { error: "The file extension must match its declared PDF or DOCX type." },
        415,
      );
    }
    const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const hasPdfSignature =
      header.length >= 5 &&
      header[0] === 0x25 &&
      header[1] === 0x50 &&
      header[2] === 0x44 &&
      header[3] === 0x46 &&
      header[4] === 0x2d;
    const hasZipSignature =
      header.length >= 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      ((header[2] === 0x03 && header[3] === 0x04) ||
        (header[2] === 0x05 && header[3] === 0x06) ||
        (header[2] === 0x07 && header[3] === 0x08));
    if ((isPdf && !hasPdfSignature) || (isDocx && !hasZipSignature)) {
      return jsonResponse(
        { error: "The file content does not match a supported PDF or DOCX file." },
        415,
      );
    }
    const safeName = file.name.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 120) || "resume";
    const id = crypto.randomUUID();
    const key = `private-admin/resumes/files/${id}`;
    try {
      const records = await readResumeIndex(bucket);
      if (
        records.filter((item) => item.profileId === requestedProfile).length >=
        MAX_RESUMES_PER_PROFILE
      ) {
        return jsonResponse(
          {
            error: `This profile already has ${MAX_RESUMES_PER_PROFILE} resumes. Delete unused resumes before uploading more.`,
          },
          409,
        );
      }
      const record: ResumeRecord = {
        id,
        filename: safeName,
        contentType: type,
        size: file.size,
        uploadedAt: new Date().toISOString(),
        status: "pending",
        profileId: requestedProfile as ResumeRecord["profileId"],
        displayName: safeName.replace(/\.(pdf|docx)$/i, ""),
        headline: "",
        summary: "",
        skills: [],
        structuredSections: { experience: [], education: [], projects: [], certifications: [] },
      };
      records.push(record);
      await runStorageTransaction(bucket, [
        {
          key,
          operation: "put",
          value: await file.arrayBuffer(),
          contentType: type,
        },
        {
          key: RESUME_INDEX_KEY,
          operation: "put",
          value: JSON.stringify(records),
          contentType: "application/json; charset=utf-8",
        },
      ]);
      return jsonResponse({ resume: record }, 201);
    } catch (error) {
      console.error("Portfolio resume upload failed while storing or indexing the resume.", error);
      return storageFailure(error, "upload");
    }
  }

  // Publish history for one profile (public fields + timestamps only).
  if (path === "/api/admin/resumes/history" && request.method === "GET") {
    const profileId = new URL(request.url).searchParams.get("profileId");
    if (!isPublicProfileId(profileId)) {
      return jsonResponse({ error: "Choose a public profile." }, 400);
    }
    const history = await readPublishHistory(bucket, profileId);
    const records = await readResumeIndex(bucket);
    const current = records.find(
      (item) => item.profileId === profileId && item.status === "approved",
    );
    return jsonResponse(
      {
        profileId,
        currentResumeId: current?.id ?? null,
        // publishedAt of the version a rollback would restore (append-only history).
        rollbackTarget: rollbackTargetPublishedAt(history, current?.id ?? null),
        entries: history.entries
          .map(({ resumeId, publishedAt, displayName, headline, kind, restoredPublishedAt }) => ({
            resumeId,
            publishedAt,
            displayName,
            headline,
            kind: kind ?? "publish",
            ...(restoredPublishedAt ? { restoredPublishedAt } : {}),
            resumeStillStored: records.some((item) => item.id === resumeId),
          }))
          .reverse(),
      },
      200,
    );
  }

  // Consistency report: the private index is the source of truth for the public feed.
  if (
    (path === "/api/admin/resumes/consistency" && request.method === "GET") ||
    (path === "/api/admin/resumes/reconcile" && request.method === "POST")
  ) {
    const records = await readResumeIndex(bucket);
    const expected = records
      .filter(
        (item) => item.status === "approved" && !!item.profileId && item.profileId !== "unassigned",
      )
      .map((item) => item.id)
      .sort();
    const feedObject = await bucket.get("public/approved-resumes.json");
    const feed = feedObject
      ? ((await feedObject.json<unknown>().catch(() => null)) as {
          resumes?: Array<{ id?: unknown }>;
        } | null)
      : null;
    const feedIds = Array.isArray(feed?.resumes)
      ? feed.resumes.map((item) => (typeof item?.id === "string" ? item.id : "")).sort()
      : null;
    const missingFiles: string[] = [];
    for (const record of records) {
      if (!(await bucket.get(`private-admin/resumes/files/${record.id}`)))
        missingFiles.push(record.id);
    }
    const feedInSync =
      feedIds !== null &&
      feedIds.length === expected.length &&
      feedIds.every((id, index) => id === expected[index]);
    if (request.method === "GET") {
      return jsonResponse(
        {
          feedInSync,
          feedReadable: feedIds !== null || !feedObject,
          expectedPublished: expected,
          feedPublished: feedIds ?? [],
          missingFiles,
        },
        200,
      );
    }
    if (missingFiles.length) {
      return jsonResponse(
        {
          error:
            "Resume reconciliation was blocked because one or more indexed originals are missing.",
          code: "RESUME_ORIGINALS_MISSING",
          missingFiles,
          reconciled: false,
        },
        409,
      );
    }
    const boundedRequest = await limitRequestBody(request, 1024);
    if (boundedRequest instanceof Response) return boundedRequest;
    try {
      await writePublishedResumeFeed(bucket, records);
    } catch (error) {
      return storageFailure(error, "reconcile");
    }
    console.info("Portfolio resume feed reconciled from the private index.", {
      published: expected.length,
      wasInSync: feedInSync,
    });
    return jsonResponse(
      { reconciled: true, wasInSync: feedInSync, published: expected, missingFiles },
      200,
    );
  }

  // Restore the previously published version for a profile.
  if (path === "/api/admin/resumes/rollback" && request.method === "POST") {
    const boundedRequest = await limitRequestBody(request, 4 * 1024);
    if (boundedRequest instanceof Response) return boundedRequest;
    const payload = (await boundedRequest.json().catch(() => null)) as {
      profileId?: unknown;
    } | null;
    const profileId = payload?.profileId;
    if (!isPublicProfileId(profileId)) {
      return jsonResponse({ error: "Choose a public profile to roll back." }, 400);
    }
    const records = await readResumeIndex(bucket);
    const history = await readPublishHistory(bucket, profileId);
    const current = records.find(
      (item) => item.profileId === profileId && item.status === "approved",
    );
    const plan = planRollback(history, current?.id);
    if (!plan.ok) return jsonResponse({ error: plan.reason }, 409);
    const targetIndex = records.findIndex((item) => item.id === plan.target.resumeId);
    if (targetIndex < 0) {
      return jsonResponse(
        {
          error:
            "The earlier version's resume record was deleted, so it cannot be restored. Upload and publish it again.",
        },
        409,
      );
    }
    const target = records[targetIndex]!;
    const after = records.map((item) =>
      item.profileId === profileId && item.status === "approved" && item.id !== target.id
        ? { ...item, status: "pending" as const }
        : item,
    );
    after[targetIndex] = {
      ...target,
      profileId,
      displayName: plan.target.displayName,
      headline: plan.target.headline,
      summary: plan.target.summary,
      skills: [...plan.target.skills],
      contact: plan.target.contact,
      structuredSections:
        (plan.target.structuredSections as ResumeRecord["structuredSections"]) ??
        target.structuredSections,
      status: "approved",
    };
    try {
      await commitResumeState(bucket, records, after, { before: history, after: plan.next });
    } catch (error) {
      return storageFailure(error, "rollback");
    }
    // Operational log without private review notes or resume content.
    console.info("Portfolio resume rolled back.", {
      profileId,
      from: current?.id ?? null,
      to: target.id,
      restoredPublishedAt: plan.target.publishedAt,
    });
    return jsonResponse({ resume: after[targetIndex], restoredFrom: plan.target.publishedAt }, 200);
  }

  const match = path.match(
    /^\/api\/admin\/resumes\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/(download|extract|publish|draft|unpublish))?$/i,
  );
  if (match) {
    const [, id, action] = match;
    const records = await readResumeIndex(bucket);
    // Snapshot of the stored state, used to revert partial writes.
    const original = records.map((item) => ({ ...item }));
    const index = records.findIndex((record) => record.id === id);
    if (index < 0) return privateNotFound();
    const record = records[index];
    if (!record) return privateNotFound();
    const fileKey = `private-admin/resumes/files/${id}`;

    if (action === "extract" && request.method === "POST") {
      const object = await bucket.get(fileKey);
      if (!object) return privateNotFound();
      try {
        const extracted = await extractResumeText(
          new Uint8Array(await object.arrayBuffer()),
          record.contentType,
        );
        return jsonResponse(
          {
            text: extracted.text,
            method: extracted.method,
            warning: extracted.warning ?? null,
          },
          200,
        );
      } catch (error) {
        return jsonResponse(
          {
            error:
              error instanceof Error ? error.message : "Could not extract text from this resume.",
          },
          422,
        );
      }
    }

    if (action === "download" && request.method === "GET") {
      const object = await bucket.get(fileKey);
      if (!object) return privateNotFound();
      const bytes = await object.arrayBuffer();
      return new Response(bytes, {
        headers: {
          "content-type": record.contentType,
          "content-disposition": `attachment; filename="${record.filename.replace(/["\\\\]/g, "_")}"`,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (action === "draft" && request.method === "POST") {
      const boundedRequest = await limitRequestBody(request, 32 * 1024);
      if (boundedRequest instanceof Response) return boundedRequest;
      request = boundedRequest;
      const payload = (await request.json().catch(() => null)) as Partial<ResumeRecord> | null;
      if (
        !payload ||
        typeof payload.displayName !== "string" ||
        typeof payload.headline !== "string" ||
        typeof payload.summary !== "string" ||
        !Array.isArray(payload.skills) ||
        payload.skills.some((skill) => typeof skill !== "string") ||
        !isValidPublicContact(payload.contact) ||
        !isValidStructuredSections(payload.structuredSections) ||
        (payload.privateReviewNotes !== undefined &&
          typeof payload.privateReviewNotes !== "string") ||
        !["abhishek", "ammu", "bava", "sai", "unassigned"].includes(String(payload.profileId))
      ) {
        return jsonResponse(
          { error: "Provide valid reviewed details and select the correct profile." },
          400,
        );
      }
      records[index] = {
        ...record,
        profileId: payload.profileId as ResumeRecord["profileId"],
        displayName: payload.displayName.slice(0, 120),
        headline: payload.headline.slice(0, 180),
        summary: payload.summary.slice(0, 3000),
        skills: payload.skills.slice(0, 60).map((skill) => skill.slice(0, 80)),
        // Replace the public contact block on every draft save. Omitting a
        // previously supplied field must remove it rather than silently retaining
        // stale contact details from an older publication.
        contact:
          payload.contact &&
          Object.values(payload.contact).some((value) => typeof value === "string" && value.trim())
            ? payload.contact
            : undefined,
        structuredSections: {
          experience: (
            payload.structuredSections?.experience ??
            record.structuredSections?.experience ??
            []
          )
            .slice(0, 30)
            .map((entry) => sanitizeStructuredEntry(entry, 1200)),
          education: (
            payload.structuredSections?.education ??
            record.structuredSections?.education ??
            []
          )
            .slice(0, 20)
            .map((entry) => sanitizeStructuredEntry(entry, 1200)),
          projects: (
            payload.structuredSections?.projects ??
            record.structuredSections?.projects ??
            []
          )
            .slice(0, 30)
            .map((entry) => sanitizeStructuredEntry(entry, 1200)),
          certifications: (
            payload.structuredSections?.certifications ??
            record.structuredSections?.certifications ??
            []
          )
            .slice(0, 40)
            .map((entry) => sanitizeStructuredEntry(entry, 500)),
        },
        privateReviewNotes: (payload.privateReviewNotes ?? record.privateReviewNotes ?? "").slice(
          0,
          12000,
        ),
        status: "pending",
      };
      try {
        await commitResumeState(bucket, original, records);
      } catch (error) {
        return storageFailure(error, "draft save");
      }
      return jsonResponse({ resume: records[index] }, 200);
    }
    if (action === "unpublish" && request.method === "POST") {
      if (record.status !== "approved")
        return jsonResponse({ error: "This resume is not currently published." }, 409);
      // Public visibility is removed; the private original and history are kept.
      records[index] = { ...record, status: "pending" };
      try {
        await commitResumeState(bucket, original, records);
      } catch (error) {
        return storageFailure(error, "unpublish");
      }
      return jsonResponse({ resume: records[index] }, 200);
    }

    if (action === "publish" && request.method === "POST") {
      const boundedRequest = await limitRequestBody(request, 32 * 1024);
      if (boundedRequest instanceof Response) return boundedRequest;
      request = boundedRequest;
      const payload = (await request.json().catch(() => null)) as Partial<ResumeRecord> | null;
      if (
        !payload ||
        typeof payload.displayName !== "string" ||
        typeof payload.headline !== "string" ||
        typeof payload.summary !== "string" ||
        !Array.isArray(payload.skills) ||
        payload.skills.some((skill) => typeof skill !== "string") ||
        !isValidPublicContact(payload.contact) ||
        !isValidStructuredSections(payload.structuredSections) ||
        (payload.privateReviewNotes !== undefined &&
          typeof payload.privateReviewNotes !== "string") ||
        !["abhishek", "ammu", "bava", "sai", "unassigned"].includes(String(payload.profileId))
      ) {
        return jsonResponse(
          { error: "Provide valid reviewed details and select the correct profile." },
          400,
        );
      }
      if (!payload.profileId || payload.profileId === "unassigned") {
        return jsonResponse(
          { error: "Assign this resume to a public profile before publishing." },
          400,
        );
      }
      records[index] = {
        ...record,
        profileId: payload.profileId as ResumeRecord["profileId"],
        displayName: payload.displayName.slice(0, 120),
        headline: payload.headline.slice(0, 180),
        summary: payload.summary.slice(0, 3000),
        skills: payload.skills.slice(0, 60).map((skill) => skill.slice(0, 80)),
        contact:
          payload.contact &&
          Object.values(payload.contact).some((value) => typeof value === "string" && value.trim())
            ? payload.contact
            : undefined,
        structuredSections: {
          experience: (
            payload.structuredSections?.experience ??
            record.structuredSections?.experience ??
            []
          )
            .slice(0, 30)
            .map((entry) => sanitizeStructuredEntry(entry, 1200)),
          education: (
            payload.structuredSections?.education ??
            record.structuredSections?.education ??
            []
          )
            .slice(0, 20)
            .map((entry) => sanitizeStructuredEntry(entry, 1200)),
          projects: (
            payload.structuredSections?.projects ??
            record.structuredSections?.projects ??
            []
          )
            .slice(0, 30)
            .map((entry) => sanitizeStructuredEntry(entry, 1200)),
          certifications: (
            payload.structuredSections?.certifications ??
            record.structuredSections?.certifications ??
            []
          )
            .slice(0, 40)
            .map((entry) => sanitizeStructuredEntry(entry, 500)),
        },
        privateReviewNotes: (payload.privateReviewNotes ?? record.privateReviewNotes ?? "").slice(
          0,
          12000,
        ),
        status: "approved",
      };
      const published = records[index]!;
      const profileId = published.profileId as ProfileId;
      // One published resume per profile: an earlier publication is superseded
      // (kept privately and in history) rather than silently left alongside.
      const supersededIds: string[] = [];
      for (let i = 0; i < records.length; i++) {
        const item = records[i]!;
        if (i !== index && item.profileId === profileId && item.status === "approved") {
          records[i] = { ...item, status: "pending" };
          supersededIds.push(item.id);
        }
      }
      let historyBefore: PublishHistory;
      try {
        historyBefore = await readPublishHistory(bucket, profileId);
      } catch (error) {
        return storageFailure(error, "publish");
      }
      const historyAfter = appendHistory(
        historyBefore,
        snapshotOf(published, new Date().toISOString()),
      );
      try {
        await commitResumeState(bucket, original, records, {
          before: historyBefore,
          after: historyAfter,
        });
      } catch (error) {
        return storageFailure(error, "publish");
      }
      return jsonResponse({ resume: published, supersededIds }, 200);
    }

    if (request.method === "DELETE" && !action) {
      const deleted = records[index]!;
      records.splice(index, 1);
      // Retention (PORT-US-036): the deleted resume's extracted draft lives only in its
      // index record (removed here) and the public feed/AI context are rebuilt from the
      // index; its history entries keep timestamps only, never its content.
      let historyChange: { before: PublishHistory; after: PublishHistory } | undefined;
      if (isPublicProfileId(deleted.profileId)) {
        try {
          const historyBefore = await readPublishHistory(bucket, deleted.profileId);
          historyChange = {
            before: historyBefore,
            after: redactDeletedResume(historyBefore, deleted.id),
          };
        } catch (error) {
          return storageFailure(error, "delete");
        }
      }
      try {
        await commitResumeState(bucket, original, records, historyChange, [
          { key: fileKey, operation: "delete" },
        ]);
      } catch (error) {
        return storageFailure(error, "delete");
      }
      return jsonResponse({ ok: true }, 200);
    }
  }

  return privateNotFound();
}

type PortfolioImageRecord = {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  uploadedAt: string;
  status: "pending" | "approved";
  profileId: "abhishek" | "ammu" | "bava" | "sai";
  alt: string;
  slot?: "gallery" | "portrait" | "project";
  projectSlug?: string;
};
const IMAGE_INDEX_KEY = "private-admin/images/index.json";
/** Storage bound per profile so repeated uploads cannot grow private storage without limit. */
const MAX_IMAGES_PER_PROFILE = 100;
const MAX_RESUMES_PER_PROFILE = 50;

function isPortfolioImageRecord(value: unknown): value is PortfolioImageRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<PortfolioImageRecord>;
  return (
    typeof record.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.id) &&
    typeof record.filename === "string" &&
    record.filename.length > 0 &&
    record.filename.length <= 120 &&
    IMAGE_TYPES.has(String(record.contentType)) &&
    Number.isSafeInteger(record.size) &&
    Number(record.size) > 0 &&
    Number(record.size) <= MAX_IMAGE_BYTES &&
    typeof record.uploadedAt === "string" &&
    Number.isFinite(Date.parse(record.uploadedAt)) &&
    (record.status === "pending" || record.status === "approved") &&
    ["abhishek", "ammu", "bava", "sai"].includes(String(record.profileId)) &&
    typeof record.alt === "string" &&
    record.alt.trim().length > 0 &&
    record.alt.length <= 300 &&
    (record.slot === undefined || ["gallery", "portrait", "project"].includes(record.slot)) &&
    (record.slot === "project"
      ? typeof record.projectSlug === "string" &&
        /^[a-z0-9][a-z0-9-]{0,79}$/.test(record.projectSlug)
      : record.projectSlug === undefined)
  );
}

/** Size, type/extension and magic-byte checks shared by image upload and replace. */
async function checkImageFile(file: File): Promise<Response | { extension: string }> {
  const result = checkImageUpload({
    name: file.name,
    type: file.type,
    size: file.size,
    head: new Uint8Array(await file.slice(0, 16).arrayBuffer()),
  });
  return result.ok
    ? { extension: result.extension }
    : jsonResponse({ error: result.error }, result.status);
}

async function readImageIndex(bucket: PrivateBucket): Promise<PortfolioImageRecord[]> {
  const object = await bucket.get(IMAGE_INDEX_KEY);
  if (!object) return [];
  const records = await object.json<unknown>();
  if (!Array.isArray(records) || !records.every(isPortfolioImageRecord)) {
    throw new Error("Stored image index failed integrity validation.");
  }
  const ids = new Set(records.map((record) => record.id));
  if (ids.size !== records.length) {
    throw new Error("Stored image index contains duplicate record IDs.");
  }
  return records;
}
/** List keys under a prefix on R2 (paged `list`) or the local disk bucket (`list(prefix)`). */
async function listBucketKeys(bucket: PrivateBucket, prefix: string): Promise<string[]> {
  const lister = (bucket as unknown as { list?: (arg: unknown) => Promise<unknown> }).list;
  if (typeof lister !== "function") {
    throw new Error("This storage binding cannot list files, so cleanup is unavailable.");
  }
  // The local disk bucket takes a prefix string and returns keys; R2 takes options.
  if ("root" in (bucket as object)) {
    const result = (await lister.call(bucket, prefix)) as unknown;
    return Array.isArray(result)
      ? result.filter((key): key is string => typeof key === "string")
      : [];
  }
  const keys: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = (await lister.call(bucket, {
      prefix,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    })) as unknown;
    const listing = result as { objects?: { key: string }[]; truncated?: boolean; cursor?: string };
    keys.push(...(listing.objects ?? []).map((object) => object.key));
    if (!listing.truncated || !listing.cursor) break;
    cursor = listing.cursor;
  }
  return keys;
}

async function writeImageIndex(
  bucket: PrivateBucket,
  records: PortfolioImageRecord[],
): Promise<void> {
  await bucket.put(IMAGE_INDEX_KEY, JSON.stringify(records), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

type BucketMutation =
  | {
      key: string;
      operation: "put";
      value: ArrayBuffer | string | Uint8Array;
      contentType?: string;
    }
  | { key: string; operation: "delete" };

/**
 * Apply a small multi-object image lifecycle change with compensating rollback.
 * Snapshot every key before the first write and include an ambiguous failing
 * operation in compensation because providers can persist then reject.
 */
async function commitImageState(bucket: PrivateBucket, mutations: BucketMutation[]): Promise<void> {
  await runStorageTransaction(bucket, mutations);
}

function isUploadedResumeFile(value: FormDataEntryValue | null): value is File {
  // Multipart File instances may come from a different runtime realm than the
  // global File constructor used by the SSR server. Validate the File surface
  // instead of relying on instanceof, which can reject otherwise valid uploads.
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<File>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.type === "string" &&
    typeof candidate.size === "number" &&
    typeof candidate.arrayBuffer === "function" &&
    typeof candidate.slice === "function"
  );
}

function isUploadedImageFile(value: FormDataEntryValue | null): value is File {
  // Avoid relying on a runtime-global File constructor: some Vite/SSR runtimes
  // expose multipart uploads as File objects without installing globalThis.File.
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<File>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.type === "string" &&
    typeof candidate.size === "number" &&
    typeof candidate.arrayBuffer === "function" &&
    typeof candidate.slice === "function"
  );
}

async function handlePortfolioImageApi(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  if (
    !path.startsWith("/api/admin/images") &&
    path !== "/api/published-images" &&
    !path.startsWith("/api/published-images/")
  )
    return null;
  const bucket = resolvePrivateBucket(env);
  if (!bucket) {
    if (path === "/api/published-images" && request.method === "GET")
      return jsonResponse({ images: [] }, 200);
    return bucketNotConfigured();
  }
  if (path === "/api/published-images" && request.method === "GET") {
    const images = (await readImageIndex(bucket))
      .filter((item) => item.status === "approved")
      .map(({ id, profileId, alt, filename, contentType, slot, projectSlug }) => ({
        id,
        profileId,
        alt,
        filename,
        contentType,
        slot: slot ?? "gallery",
        ...(slot === "project" && projectSlug ? { projectSlug } : {}),
        src: `/api/published-images/${id}`,
      }));
    return jsonResponse({ images }, 200, { "cache-control": PUBLIC_FEED_CACHE });
  }
  const publicImage = path.match(/^\/api\/published-images\/([a-f0-9-]+)$/);
  if (publicImage && request.method === "GET") {
    const record = (await readImageIndex(bucket)).find(
      (item) => item.id === publicImage[1] && item.status === "approved",
    );
    if (!record) return privateNotFound();
    const object = await bucket.get(`public/profile-images/${record.id}`);
    if (!object) return privateNotFound();
    return new Response(await object.arrayBuffer(), {
      headers: {
        "content-type": record.contentType,
        "cache-control": PUBLIC_IMAGE_CACHE,
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  if (["POST", "DELETE"].includes(request.method)) {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
  }
  if (path === "/api/admin/images" && request.method === "GET")
    return jsonResponse(
      {
        images: await readImageIndex(bucket),
        storageMode: isLocalDevelopmentBucket(bucket) ? "local-disk" : "persistent",
      },
      200,
    );
  if (path === "/api/admin/images" && request.method === "POST") {
    const boundedRequest = await limitRequestBody(request, MAX_IMAGE_BYTES + 1024 * 1024);
    if (boundedRequest instanceof Response) return boundedRequest;
    request = boundedRequest;
    const form = await request.formData().catch(() => null);
    const file = form?.get("file") ?? null;
    const profileId = form?.get("profileId");
    const alt = form?.get("alt");
    const requestedSlot = form?.get("slot");
    const slot = ["portrait", "gallery", "project"].includes(String(requestedSlot))
      ? (requestedSlot as "portrait" | "gallery" | "project")
      : null;
    const requestedProjectSlug = form?.get("projectSlug");
    const projectSlug = typeof requestedProjectSlug === "string" ? requestedProjectSlug.trim() : "";
    const publishOnUpload = form?.get("publishOnUpload") === "true";
    if (
      !isUploadedImageFile(file) ||
      typeof profileId !== "string" ||
      !["abhishek", "ammu", "bava", "sai"].includes(profileId) ||
      typeof alt !== "string" ||
      !alt.trim() ||
      !slot ||
      (slot === "project" && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(projectSlug)) ||
      (slot !== "project" && projectSlug !== "")
    )
      return jsonResponse(
        { error: "Choose an image, profile, image placement and descriptive alt text." },
        400,
      );
    const checked = await checkImageFile(file);
    if (checked instanceof Response) return checked;
    const expectedExtension = checked.extension;
    const id = crypto.randomUUID();
    const filename =
      file.name.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 120) || `image${expectedExtension}`;
    const privateKey = `private-admin/images/files/${id}`;
    const publicKey = `public/profile-images/${id}`;
    try {
      const records = await readImageIndex(bucket);
      if (records.filter((item) => item.profileId === profileId).length >= MAX_IMAGES_PER_PROFILE) {
        return jsonResponse(
          {
            error: `This profile already has ${MAX_IMAGES_PER_PROFILE} images. Delete unused images before uploading more.`,
          },
          409,
        );
      }
      const record: PortfolioImageRecord = {
        id,
        filename,
        contentType: file.type,
        size: file.size,
        uploadedAt: new Date().toISOString(),
        status: publishOnUpload ? "approved" : "pending",
        profileId: profileId as PortfolioImageRecord["profileId"],
        alt: alt.trim().slice(0, 300),
        slot,
        ...(slot === "project" ? { projectSlug } : {}),
      };
      const bytes = await file.arrayBuffer();
      records.push(record);
      await commitImageState(bucket, [
        { key: privateKey, operation: "put", value: bytes, contentType: file.type },
        ...(publishOnUpload
          ? [{ key: publicKey, operation: "put" as const, value: bytes, contentType: file.type }]
          : []),
        {
          key: IMAGE_INDEX_KEY,
          operation: "put",
          value: JSON.stringify(records),
          contentType: "application/json; charset=utf-8",
        },
      ]);
      return jsonResponse({ image: record }, 201);
    } catch (error) {
      // Keep the API failure actionable during local development instead of
      // allowing the framework to replace it with an opaque HTTPError response.
      const restored = error instanceof StorageTransactionError ? error.restored : false;
      console.error("Portfolio image upload failed while storing or indexing the image.", error);
      return jsonResponse(
        {
          error: restored
            ? "Image upload failed; no changes were retained. Check the development server terminal and retry."
            : "Image upload failed part-way and compensation was incomplete. Review image storage consistency before retrying.",
          code: "IMAGE_UPLOAD_STORAGE_FAILED",
          restored,
          ...(import.meta.env.DEV === true
            ? { detail: error instanceof Error ? error.message : "Unknown image storage error." }
            : {}),
        },
        500,
      );
    }
  }
  // Remove private files no longer referenced by the index, superseded versions,
  // and public copies of images that are not currently published.
  if (path === "/api/admin/images/cleanup" && request.method === "POST") {
    const records = await readImageIndex(bucket);
    const ids = new Set(records.map((item) => item.id));
    const approved = new Set(
      records.filter((item) => item.status === "approved").map((item) => item.id),
    );
    let removed = 0;
    try {
      for (const key of await listBucketKeys(bucket, "private-admin/images/superseded/")) {
        await bucket.delete(key);
        removed += 1;
      }
      for (const key of await listBucketKeys(bucket, "private-admin/images/files/")) {
        if (!ids.has(key.slice("private-admin/images/files/".length))) {
          await bucket.delete(key);
          removed += 1;
        }
      }
      for (const key of await listBucketKeys(bucket, "public/profile-images/")) {
        if (!approved.has(key.slice("public/profile-images/".length))) {
          await bucket.delete(key);
          removed += 1;
        }
      }
    } catch (error) {
      return imageStorageFailure(error, "clean up");
    }
    return jsonResponse({ removed }, 200);
  }

  // Owner-only preview of the private original (works for unpublished images too).
  const previewMatch = path.match(/^\/api\/admin\/images\/([a-f0-9-]+)\/file$/);
  if (previewMatch && request.method === "GET") {
    const id = previewMatch[1]!;
    const record = (await readImageIndex(bucket)).find((item) => item.id === id);
    if (!record) return privateNotFound();
    const object = await bucket.get(`private-admin/images/files/${id}`);
    if (!object) return privateNotFound();
    return new Response(await object.arrayBuffer(), {
      headers: {
        "content-type": record.contentType,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex",
      },
    });
  }

  // Enumerate only snapshots that have validated metadata. Older byte-only
  // snapshots remain private and are intentionally not offered for restoration.
  const versionsMatch = path.match(/^\/api\/admin\/images\/([a-f0-9-]+)\/versions$/);
  if (versionsMatch && request.method === "GET") {
    const id = versionsMatch[1]!;
    const records = await readImageIndex(bucket);
    if (!records.some((item) => item.id === id)) return privateNotFound();
    const prefix = `private-admin/images/superseded/${id}/`;
    const keys = await listBucketKeys(bucket, prefix);
    const candidates = keys
      .filter((key) => key.endsWith(".json"))
      .map((key) => key.slice(prefix.length, -5))
      .filter((version) => /^\d{13}-[a-f0-9]{8}$/.test(version))
      .sort((a, b) => b.localeCompare(a));
    const versions: Array<{
      version: string;
      filename: string;
      contentType: string;
      size: number;
      uploadedAt: string;
    }> = [];
    for (const version of candidates) {
      const metadataObject = await bucket.get(`${prefix}${version}.json`);
      const imageObject = await bucket.get(`${prefix}${version}`);
      if (!metadataObject || !imageObject) continue;
      const metadata = await metadataObject.json<unknown>().catch(() => null);
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
      const value = metadata as Record<string, unknown>;
      if (
        typeof value["filename"] !== "string" ||
        value["filename"].length < 1 ||
        value["filename"].length > 120 ||
        typeof value["contentType"] !== "string" ||
        !IMAGE_TYPES.has(value["contentType"]) ||
        !Number.isSafeInteger(value["size"]) ||
        Number(value["size"]) <= 0 ||
        Number(value["size"]) > MAX_IMAGE_BYTES ||
        typeof value["uploadedAt"] !== "string" ||
        !Number.isFinite(Date.parse(value["uploadedAt"]))
      )
        continue;
      if (imageObject.size !== undefined && imageObject.size !== Number(value["size"])) continue;
      versions.push({
        version,
        filename: value["filename"],
        contentType: value["contentType"],
        size: Number(value["size"]),
        uploadedAt: value["uploadedAt"],
      });
    }
    return jsonResponse({ versions }, 200);
  }

  // Restore a selected immutable snapshot. Snapshot the current version first,
  // then atomically update private bytes, public bytes (when approved), metadata
  // and the index through the compensating-write helper.
  const restoreMatch = path.match(/^\/api\/admin\/images\/([a-f0-9-]+)\/restore$/);
  if (restoreMatch && request.method === "POST") {
    const id = restoreMatch[1]!;
    const boundedRequest = await limitRequestBody(request, 2048);
    if (boundedRequest instanceof Response) return boundedRequest;
    const payload = (await boundedRequest.json().catch(() => null)) as { version?: unknown } | null;
    const version = payload?.version;
    if (typeof version !== "string" || !/^\d{13}-[a-f0-9]{8}$/.test(version)) {
      return jsonResponse({ error: "Choose a valid image version to restore." }, 400);
    }
    const records = await readImageIndex(bucket);
    const index = records.findIndex((item) => item.id === id);
    const record = index < 0 ? undefined : records[index];
    if (!record) return privateNotFound();
    const prefix = `private-admin/images/superseded/${id}/`;
    const target = await bucket.get(`${prefix}${version}`);
    const metadataObject = await bucket.get(`${prefix}${version}.json`);
    if (!target || !metadataObject) {
      return jsonResponse(
        { error: "This image version is unavailable or cannot be restored safely." },
        409,
      );
    }
    const metadata = await metadataObject.json<unknown>().catch(() => null);
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      return jsonResponse({ error: "The saved image version metadata is invalid." }, 409);
    }
    const value = metadata as Record<string, unknown>;
    if (
      typeof value["filename"] !== "string" ||
      value["filename"].length < 1 ||
      value["filename"].length > 120 ||
      typeof value["contentType"] !== "string" ||
      !IMAGE_TYPES.has(value["contentType"]) ||
      !Number.isSafeInteger(value["size"]) ||
      Number(value["size"]) <= 0 ||
      Number(value["size"]) > MAX_IMAGE_BYTES ||
      typeof value["uploadedAt"] !== "string" ||
      !Number.isFinite(Date.parse(value["uploadedAt"]))
    ) {
      return jsonResponse({ error: "The saved image version metadata failed validation." }, 409);
    }
    const targetBytes = await target.arrayBuffer();
    if (targetBytes.byteLength !== Number(value["size"])) {
      return jsonResponse(
        { error: "The saved image version failed its size-integrity check." },
        409,
      );
    }
    const signature = new Uint8Array(targetBytes, 0, Math.min(16, targetBytes.byteLength));
    const signatureValid =
      value["contentType"] === "image/jpeg"
        ? signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
        : value["contentType"] === "image/png"
          ? signature[0] === 0x89 &&
            signature[1] === 0x50 &&
            signature[2] === 0x4e &&
            signature[3] === 0x47
          : value["contentType"] === "image/webp"
            ? String.fromCharCode(...signature.slice(0, 4)) === "RIFF" &&
              String.fromCharCode(...signature.slice(8, 12)) === "WEBP"
            : value["contentType"] === "image/avif"
              ? String.fromCharCode(...signature.slice(4, 12)).includes("ftypavif") ||
                String.fromCharCode(...signature.slice(4, 12)).includes("ftypavis")
              : false;
    if (!signatureValid) {
      return jsonResponse(
        { error: "The saved image version failed its file-signature check." },
        409,
      );
    }
    const privateKey = `private-admin/images/files/${id}`;
    const currentObject = await bucket.get(privateKey);
    if (!currentObject) return privateNotFound();
    const currentBytes = await currentObject.arrayBuffer();
    const currentVersion = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const currentPrefix = `${prefix}${currentVersion}`;
    const restoredRecord: PortfolioImageRecord = {
      ...record,
      filename: value["filename"],
      contentType: value["contentType"],
      size: Number(value["size"]),
      uploadedAt: new Date().toISOString(),
    };
    records[index] = restoredRecord;
    try {
      await commitImageState(bucket, [
        {
          key: currentPrefix,
          operation: "put",
          value: currentBytes,
          contentType: record.contentType,
        },
        {
          key: `${currentPrefix}.json`,
          operation: "put",
          value: JSON.stringify({
            filename: record.filename,
            contentType: record.contentType,
            size: record.size,
            uploadedAt: record.uploadedAt,
          }),
          contentType: "application/json; charset=utf-8",
        },
        {
          key: privateKey,
          operation: "put",
          value: targetBytes,
          contentType: value["contentType"],
        },
        ...(record.status === "approved"
          ? [
              {
                key: `public/profile-images/${id}`,
                operation: "put" as const,
                value: targetBytes,
                contentType: value["contentType"],
              },
            ]
          : []),
        {
          key: IMAGE_INDEX_KEY,
          operation: "put",
          value: JSON.stringify(records),
          contentType: "application/json; charset=utf-8",
        },
      ]);
    } catch (error) {
      return imageStorageFailure(error, "restore");
    }
    return jsonResponse({ image: restoredRecord, restored: true }, 200);
  }

  // Replace an image's file in place (same id, placement and alt text). The previous
  // file is kept privately as a superseded version until cleanup; on failure the
  // previous private and public files are restored.
  const replaceMatch = path.match(/^\/api\/admin\/images\/([a-f0-9-]+)\/replace$/);
  if (replaceMatch && request.method === "POST") {
    const id = replaceMatch[1]!;
    const boundedRequest = await limitRequestBody(request, MAX_IMAGE_BYTES + 1024 * 1024);
    if (boundedRequest instanceof Response) return boundedRequest;
    const form = await boundedRequest.formData().catch(() => null);
    const file = form?.get("file") ?? null;
    if (!isUploadedImageFile(file))
      return jsonResponse({ error: "Choose a replacement image." }, 400);
    const checked = await checkImageFile(file);
    if (checked instanceof Response) return checked;
    const records = await readImageIndex(bucket);
    const index = records.findIndex((item) => item.id === id);
    const record = index < 0 ? undefined : records[index];
    if (!record) return privateNotFound();
    const privateKey = `private-admin/images/files/${id}`;
    const publicKey = `public/profile-images/${id}`;
    const previous = await bucket.get(privateKey);
    if (!previous) return privateNotFound();
    const previousBytes = await previous.arrayBuffer();
    const supersededVersion = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const supersededKey = `private-admin/images/superseded/${id}/${supersededVersion}`;
    const bytes = await file.arrayBuffer();
    const filename =
      file.name.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 120) || `image${checked.extension}`;
    records[index] = {
      ...record,
      filename,
      contentType: file.type,
      size: file.size,
      uploadedAt: new Date().toISOString(),
    };
    try {
      await commitImageState(bucket, [
        {
          key: supersededKey,
          operation: "put",
          value: previousBytes,
          contentType: record.contentType,
        },
        {
          key: `${supersededKey}.json`,
          operation: "put",
          value: JSON.stringify({
            filename: record.filename,
            contentType: record.contentType,
            size: record.size,
            uploadedAt: record.uploadedAt,
          }),
          contentType: "application/json; charset=utf-8",
        },
        { key: privateKey, operation: "put", value: bytes, contentType: file.type },
        ...(record.status === "approved"
          ? [{ key: publicKey, operation: "put" as const, value: bytes, contentType: file.type }]
          : []),
        {
          key: IMAGE_INDEX_KEY,
          operation: "put",
          value: JSON.stringify(records),
          contentType: "application/json; charset=utf-8",
        },
      ]);
    } catch (error) {
      return imageStorageFailure(error, "replace");
    }
    return jsonResponse({ image: records[index], replaced: true }, 200);
  }

  const match = path.match(/^\/api\/admin\/images\/([a-f0-9-]+)(?:\/(publish|unpublish))?$/);
  if (match) {
    const [, id, action] = match;
    const records = await readImageIndex(bucket);
    const index = records.findIndex((item) => item.id === id);
    const record = index < 0 ? undefined : records[index];
    if (!record) return privateNotFound();
    if (action === "publish" && request.method === "POST") {
      const object = await bucket.get(`private-admin/images/files/${id}`);
      if (!object) return privateNotFound();
      const bytes = await object.arrayBuffer();
      records[index] = { ...record, status: "approved" };
      try {
        await commitImageState(bucket, [
          {
            key: `public/profile-images/${id}`,
            operation: "put",
            value: bytes,
            contentType: record.contentType,
          },
          {
            key: IMAGE_INDEX_KEY,
            operation: "put",
            value: JSON.stringify(records),
            contentType: "application/json; charset=utf-8",
          },
        ]);
      } catch (error) {
        return imageStorageFailure(error, "publish");
      }
      return jsonResponse({ image: records[index] }, 200);
    }
    if (action === "unpublish" && request.method === "POST") {
      if (record.status !== "approved")
        return jsonResponse({ error: "This image is not currently published." }, 409);
      records[index] = { ...record, status: "pending" };
      try {
        await commitImageState(bucket, [
          { key: `public/profile-images/${id}`, operation: "delete" },
          {
            key: IMAGE_INDEX_KEY,
            operation: "put",
            value: JSON.stringify(records),
            contentType: "application/json; charset=utf-8",
          },
        ]);
      } catch (error) {
        return imageStorageFailure(error, "unpublish");
      }
      return jsonResponse({ image: records[index] }, 200);
    }
    if (!action && request.method === "DELETE") {
      // Remove public/private bytes and update the index as one compensating
      // operation. If any provider call fails ambiguously, restore every prior key.
      records.splice(index, 1);
      try {
        await commitImageState(bucket, [
          { key: `public/profile-images/${id}`, operation: "delete" },
          {
            key: IMAGE_INDEX_KEY,
            operation: "put",
            value: JSON.stringify(records),
            contentType: "application/json; charset=utf-8",
          },
          { key: `private-admin/images/files/${id}`, operation: "delete" },
        ]);
      } catch (error) {
        return imageStorageFailure(error, "delete");
      }
      // Superseded versions belong to the deleted image: remove them too so no orphaned bytes remain.
      // Best effort; the cleanup action also sweeps anything left behind.
      try {
        for (const key of await listBucketKeys(bucket, `private-admin/images/superseded/${id}/`)) {
          await bucket.delete(key);
        }
      } catch (error) {
        console.error("Superseded image versions could not be removed after delete.", error);
      }
      return jsonResponse({ ok: true }, 200);
    }
  }
  return privateNotFound();
}
// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

async function attachPublishedResumeContext(
  request: Request,
  env: unknown,
): Promise<Request | Response> {
  const boundedRequest = await limitRequestBody(request, 70 * 1024);
  if (boundedRequest instanceof Response) return boundedRequest;

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = await boundedRequest.clone().json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "Invalid request." }, 400);
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Invalid request." }, 400);
  }

  const profileId = typeof payload["person"] === "string" ? payload["person"] : "abhishek";
  if (!["abhishek", "ammu", "bava", "sai"].includes(profileId)) return boundedRequest;

  // Always overwrite the internal field: a browser cannot choose the resume
  // facts used by the model, even if it submits a forged _publishedResume.
  let publishedResume: Record<string, unknown> | null = null;
  const bucket = resolvePrivateBucket(env);
  if (bucket) {
    try {
      const object = await bucket.get("public/approved-resumes.json");
      if (object) {
        const feed = await object.json<{ resumes?: unknown[] }>();
        const candidates = Array.isArray(feed.resumes)
          ? feed.resumes.filter(
              (item): item is Record<string, unknown> =>
                !!item &&
                typeof item === "object" &&
                !Array.isArray(item) &&
                (item as Record<string, unknown>)["profileId"] === profileId,
            )
          : [];
        const timestamp = (record: Record<string, unknown>): number => {
          const uploadedAt = record["uploadedAt"];
          if (typeof uploadedAt !== "string") return 0;
          const parsed = Date.parse(uploadedAt);
          return Number.isFinite(parsed) ? parsed : 0;
        };
        candidates.sort((a, b) => timestamp(b) - timestamp(a));
        const latest = candidates[0];
        if (latest) {
          const candidate = JSON.stringify(latest);
          if (new TextEncoder().encode(candidate).byteLength <= 20 * 1024) publishedResume = latest;
        }
      }
    } catch (error) {
      // A missing or unreadable publication must not expose private drafts or
      // block the static portfolio assistant.
      console.error("Could not load the approved resume context for portfolio chat.", error);
    }
  }

  // Attach only the selected profile's currently published CMS content.
  // Drafts and unpublished versions remain private and are never sent to AI.
  let cmsContent: unknown = null;
  if (bucket && isContentProfileId(profileId)) {
    try {
      const published = publishedContent(await readContentDocument(bucket, profileId));
      if (published) {
        const candidate = JSON.stringify(published);
        if (new TextEncoder().encode(candidate).byteLength <= 20 * 1024) cmsContent = published;
      }
    } catch (error) {
      console.error("Could not load published CMS context for portfolio chat.", error);
    }
  }

  // Only the selected profile's *published* persona is attached (PORT-US-038).
  const persona = await loadPublishedPersona(env, profileId);

  // Discard any client-supplied internal fields before adding trusted data.
  const clientPayload = { ...payload };
  delete clientPayload["_publishedResume"];
  delete clientPayload["_publishedContent"];
  delete clientPayload["_persona"];
  let body = JSON.stringify({
    ...clientPayload,
    _publishedResume: publishedResume,
    _publishedContent: cmsContent,
    _persona: persona,
  });
  const encoder = new TextEncoder();
  if (encoder.encode(body).byteLength > 70 * 1024) {
    // Preserve a valid user request when its body leaves no room for resume
    // context; the chat route will then use its static verified profile data.
    body = JSON.stringify({
      ...clientPayload,
      _publishedResume: null,
      _publishedContent: null,
      _persona: persona,
    });
  }
  if (encoder.encode(body).byteLength > 70 * 1024) {
    return jsonResponse({ error: "Request body exceeds the allowed size." }, 413);
  }

  const headers = new Headers(boundedRequest.headers);
  headers.delete("content-length");
  return new Request(boundedRequest.url, {
    method: boundedRequest.method,
    headers,
    body,
    redirect: boundedRequest.redirect,
    signal: boundedRequest.signal,
  });
}

// ---------------------------------------------------------------------------
// Owner-configured AI personas (PORT-US-038). Private storage, owner-only.
// ---------------------------------------------------------------------------

async function readPersonaDocumentVersioned(
  bucket: PrivateBucket,
  profileId: PersonaProfileId,
): Promise<{ doc: PersonaDocument; etag: string | undefined }> {
  const object = await bucket.get(personaKey(profileId));
  if (!object) return { doc: emptyPersonaDocument(profileId), etag: undefined };
  const value = await object.json<unknown>();
  if (!isPersonaDocument(value, profileId)) {
    throw new Error("Stored persona failed integrity validation.");
  }
  return { doc: value, etag: object.etag };
}

async function readPersonaDocument(
  bucket: PrivateBucket,
  profileId: PersonaProfileId,
): Promise<PersonaDocument> {
  return (await readPersonaDocumentVersioned(bucket, profileId)).doc;
}

async function writePersonaDocument(
  bucket: PrivateBucket,
  doc: PersonaDocument,
  etag: string | undefined,
): Promise<void> {
  await putIfUnchanged(bucket, personaKey(doc.profileId), JSON.stringify(doc), etag);
}

/** Published persona for one profile, or null. Never throws (chat must not break). */
async function loadPublishedPersona(
  env: unknown,
  profileId: string,
): Promise<(PersonaConfig & { profileId: PersonaProfileId }) | null> {
  if (!isPersonaProfileId(profileId)) return null;
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return null;
  try {
    const config = publishedPersona(await readPersonaDocument(bucket, profileId));
    return config ? { ...config, profileId } : null;
  } catch (error) {
    console.error("Could not load the published persona for portfolio chat.", error);
    return null;
  }
}

/**
 * Owner-only operational view (D4.12 / D4.18): storage reachability, interrupted-write recovery
 * state, which AI provider is active (never its key or URL), the daily AI cap and recent usage
 * counters. Counters only; no prompts, answers or visitor identifiers exist in this data.
 */
async function handleMonitoringApi(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  if (path !== "/api/admin/monitoring") return null;
  if (request.method !== "GET") return privateNotFound();
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  const bucket = resolvePrivateBucket(env);
  const aiEnv = aiEnvFrom(env, typeof process !== "undefined" ? process.env : undefined);
  const provider = describeAiProvider(aiEnv);
  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    storage: { configured: Boolean(bucket), reachable: false },
    recovery: null,
    profiles: null,
    ai: {
      provider: provider.provider,
      jarvisEnabled: aiEnv["JARVIS_AI_ENABLED"] !== "false",
      paidFallbackApproved: provider.paidFallbackApproved,
      dailyLimit: parseDailyLimit(aiEnv["PORTFOLIO_AI_DAILY_LIMIT"]),
      pendingUnsaved: 0,
      usage: [],
    },
  };
  {
    // Without storage the cap applies per isolate; show that same figure so monitoring agrees with
    // what the budget check enforces. Replaced by the stored view below when storage is readable.
    const isolate = usageTrackerFor(bucket).isolateToday();
    const limit = parseDailyLimit(aiEnv["PORTFOLIO_AI_DAILY_LIMIT"]);
    const day = usageDayKey(Date.now());
    (report["ai"] as Record<string, unknown>)["budget"] = {
      day,
      limit,
      billableToday: isolate.billable,
      remaining: limit === null ? null : Math.max(0, limit - isolate.billable),
      byProfile: isolate.byProfile,
      byProfileBilled: isolate.byProfileBilled,
      byProfileRefused: Object.fromEntries(
        AI_USAGE_PROFILES.map((p) => [
          p,
          Math.max(0, isolate.byProfile[p] - isolate.byProfileBilled[p]),
        ]),
      ),
      scope: "isolate",
    };
  }
  if (bucket) {
    const tracker = usageTrackerFor(bucket);
    try {
      await tracker.flush();
      await bucket.get("private-admin/.health-probe");
      report["storage"] = {
        configured: true,
        reachable: true,
        kind: isLocalDevelopmentBucket(bucket)
          ? "local-disk"
          : bucket === e2eMemoryBucket
            ? "memory"
            : "r2",
      };
      report["recovery"] = await storageRecoveryStatus(bucket);
      report["asaaEvents"] = await eventsSummary(bucket, resolveEventsConfig(env));
      const usage = await readAiUsage(bucket, 7);
      const limit = parseDailyLimit(aiEnv["PORTFOLIO_AI_DAILY_LIMIT"]);
      report["ai"] = {
        ...(report["ai"] as Record<string, unknown>),
        pendingUnsaved: tracker.pendingCount(),
        usage,
        budget: {
          ...summarizeAiBudget(usage[0], usageDayKey(Date.now()), limit),
          scope: "storage",
        },
      };
      // Media and documents per profile, from the private indexes (the source of truth).
      const [imageIndex, resumeIndex] = await Promise.all([
        readImageIndex(bucket),
        readResumeIndex(bucket),
      ]);
      report["profiles"] = summarizeProfileStorage(imageIndex, resumeIndex, {
        imagesPerProfile: MAX_IMAGES_PER_PROFILE,
        resumesPerProfile: MAX_RESUMES_PER_PROFILE,
      });
    } catch (error) {
      console.error("Monitoring read failed.", error);
    }
  }
  return jsonResponse(report, 200, { "cache-control": "no-store" });
}

async function handlePersonaApi(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  if (path !== "/api/admin/personas" && !path.startsWith("/api/admin/personas/")) return null;
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
  }
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return bucketNotConfigured();

  if (path === "/api/admin/personas" && request.method === "GET") {
    const profileId = new URL(request.url).searchParams.get("profileId");
    if (!isPersonaProfileId(profileId)) return jsonResponse({ error: "Choose a profile." }, 400);
    try {
      return jsonResponse({ persona: await readPersonaDocument(bucket, profileId) }, 200);
    } catch (error) {
      return storageFailure(error, "read persona");
    }
  }

  const action = path.match(/^\/api\/admin\/personas\/(draft|publish|rollback|unpublish)$/)?.[1];
  if (!action || request.method !== "POST") return privateNotFound();
  const bounded = await limitRequestBody(request, 16 * 1024);
  if (bounded instanceof Response) return bounded;
  const payload = (await bounded.json().catch(() => null)) as {
    profileId?: unknown;
    config?: unknown;
    version?: unknown;
  } | null;
  const profileId = payload?.profileId;
  if (!isPersonaProfileId(profileId)) return jsonResponse({ error: "Choose a profile." }, 400);

  let doc: PersonaDocument;
  let docEtag: string | undefined;
  try {
    ({ doc, etag: docEtag } = await readPersonaDocumentVersioned(bucket, profileId));
  } catch (error) {
    return storageFailure(error, "read persona");
  }
  const now = new Date().toISOString();
  let next: PersonaDocument;
  try {
    if (action === "draft") {
      const validated = validatePersonaConfig(payload?.config);
      if (!validated.ok) return jsonResponse({ error: validated.errors.join(" ") }, 400);
      next = saveDraft(doc, validated.config, now);
    } else if (action === "publish") {
      next = publishDraft(doc, now);
    } else if (action === "rollback") {
      if (typeof payload?.version !== "number") {
        return jsonResponse({ error: "Choose a version to restore." }, 400);
      }
      next = rollbackTo(doc, payload.version, now);
    } else {
      next = unpublish(doc);
    }
  } catch (error) {
    return jsonResponse(
      { error: error instanceof Error ? error.message : "Invalid request." },
      409,
    );
  }
  try {
    await writePersonaDocument(bucket, next, docEtag);
  } catch (error) {
    if (error instanceof ConcurrentModificationError) {
      return jsonResponse({ error: error.message, code: "CONCURRENT_MODIFICATION" }, 409);
    }
    return storageFailure(error, `persona ${action}`);
  }
  // Operational log without persona text.
  console.info("Portfolio persona updated.", {
    profileId,
    action,
    publishedVersion: next.publishedVersion,
  });
  return jsonResponse({ persona: next }, 200);
}

// ---------------------------------------------------------------------------
// Owner-managed CMS content (PORT-US-035). Private storage; public read of the
// published version only. Logs carry ids and versions, never content text.
// ---------------------------------------------------------------------------

async function readContentDocumentVersioned(
  bucket: PrivateBucket,
  profileId: ContentProfileId,
): Promise<{ doc: ContentDocument; etag: string | undefined }> {
  const object = await bucket.get(contentKey(profileId));
  if (!object) return { doc: emptyContentDocument(profileId), etag: undefined };
  const value = await object.json<unknown>();
  if (!isContentDocument(value, profileId)) {
    throw new Error("Stored content failed integrity validation.");
  }
  return { doc: value, etag: object.etag };
}

async function readContentDocument(
  bucket: PrivateBucket,
  profileId: ContentProfileId,
): Promise<ContentDocument> {
  return (await readContentDocumentVersioned(bucket, profileId)).doc;
}

/**
 * Request-scoped reader: each profile's content document is read at most once per request, so a
 * project page view does not hit storage repeatedly. The memo lives only as long as the request
 * (no cross-request cache), so an unpublish is visible on the very next request.
 */
type ScopedContentReader = (profileId: ContentProfileId) => Promise<ContentDocument>;
function createScopedContentReader(bucket: PrivateBucket): ScopedContentReader {
  const reads = new Map<ContentProfileId, Promise<ContentDocument>>();
  return (profileId) => {
    let read = reads.get(profileId);
    if (!read) {
      read = readContentDocument(bucket, profileId);
      reads.set(profileId, read);
    }
    return read;
  };
}

/**
 * POST /api/admin/ai/draft: ask JARVIS for a suggested rewrite of one allow-listed text field.
 * Admin-only and same-origin. It never touches storage; the admin must save and publish any
 * suggestion through the content API, so the AI cannot change public content on its own.
 */
async function handleAiDraftApi(request: Request, env: unknown): Promise<Response | null> {
  if (normalizedPath(request) !== "/api/admin/ai/draft") return null;
  if (request.method !== "POST") return privateNotFound();
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
  const bounded = await limitRequestBody(request, 16 * 1024);
  if (bounded instanceof Response) return bounded;
  const payload = (await bounded.json().catch(() => null)) as Record<string, unknown> | null;
  const profileId = payload?.["profileId"];
  const field = payload?.["field"];
  const currentText = payload?.["currentText"] ?? "";
  const instruction = payload?.["instruction"];
  if (!isContentProfileId(profileId)) return jsonResponse({ error: "Choose a profile." }, 400);
  if (!isAiDraftField(field)) return jsonResponse({ error: "This field cannot be drafted." }, 400);
  if (typeof currentText !== "string" || currentText.length > 4000) {
    return jsonResponse({ error: "Current text must be 4000 characters or fewer." }, 400);
  }
  if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 500) {
    return jsonResponse({ error: "Give an instruction of 1 to 500 characters." }, 400);
  }
  const aiEnv = aiEnvFrom(env, typeof process !== "undefined" ? process.env : undefined);
  const result = await requestAiDraft(
    aiEnv,
    { profileId, field, currentText, instruction: instruction.trim() },
    correlationRequestId(request.headers.get("x-request-id")),
  );
  if (result.ok) {
    return jsonResponse({ suggestion: result.suggestion, field, applied: false }, 200);
  }
  const status = result.code === "NOT_YET_AVAILABLE" ? 503 : result.code === "TIMEOUT" ? 504 : 502;
  return jsonResponse(
    {
      code: result.code,
      error:
        result.code === "NOT_YET_AVAILABLE"
          ? "AI drafting is NOT_YET_AVAILABLE: the JARVIS gateway is not configured."
          : "AI drafting is unavailable right now. Your content was not changed.",
    },
    status,
  );
}

async function handleContentApi(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  if (path === "/api/published-content" && request.method === "GET") {
    const profileId = new URL(request.url).searchParams.get("profileId");
    if (!isContentProfileId(profileId)) return jsonResponse({ error: "Unknown profile." }, 400);
    const bucket = resolvePrivateBucket(env);
    if (!bucket) return jsonResponse({ profileId, content: null }, 200);
    try {
      const content = publishedContent(await readContentDocument(bucket, profileId));
      return jsonResponse({ profileId, content }, 200, { "cache-control": PUBLIC_FEED_CACHE });
    } catch (error) {
      console.error("Could not read published portfolio content.", error);
      // Pages fall back to curated static content.
      return jsonResponse({ profileId, content: null }, 200);
    }
  }
  if (path !== "/api/admin/content" && !path.startsWith("/api/admin/content/")) return null;
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
  }
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return bucketNotConfigured();

  if (path === "/api/admin/content" && request.method === "GET") {
    const profileId = new URL(request.url).searchParams.get("profileId");
    if (!isContentProfileId(profileId)) return jsonResponse({ error: "Choose a profile." }, 400);
    try {
      return jsonResponse({ document: await readContentDocument(bucket, profileId) }, 200);
    } catch (error) {
      return storageFailure(error, "read content");
    }
  }

  const action = path.match(
    /^\/api\/admin\/content\/(draft|publish|rollback|unpublish|review)$/,
  )?.[1];
  if (!action || request.method !== "POST") return privateNotFound();
  const bounded = await limitRequestBody(request, 128 * 1024);
  if (bounded instanceof Response) return bounded;
  const payload = (await bounded.json().catch(() => null)) as {
    profileId?: unknown;
    content?: unknown;
    version?: unknown;
    reviewer?: unknown;
    checks?: unknown;
    exceptions?: unknown;
  } | null;
  const profileId = payload?.profileId;
  if (!isContentProfileId(profileId)) return jsonResponse({ error: "Choose a profile." }, 400);

  let doc: ContentDocument;
  let docEtag: string | undefined;
  try {
    ({ doc, etag: docEtag } = await readContentDocumentVersioned(bucket, profileId));
  } catch (error) {
    return storageFailure(error, "read content");
  }
  const now = new Date().toISOString();
  let next: ContentDocument;
  try {
    if (action === "draft") {
      const validated = validateContentOverrides(payload?.content);
      if (!validated.ok) return jsonResponse({ error: validated.errors.join(" ") }, 400);
      next = saveContentDraft(doc, validated.content, now);
    } else if (action === "publish") {
      next = publishContentDraft(doc, now);
    } else if (action === "rollback") {
      if (typeof payload?.version !== "number") {
        return jsonResponse({ error: "Choose a version to restore." }, 400);
      }
      next = rollbackContent(doc, payload.version, now);
    } else if (action === "review") {
      if (
        typeof payload?.reviewer !== "string" ||
        !payload.checks ||
        typeof payload.checks !== "object"
      ) {
        return jsonResponse({ error: "Reviewer and profile review checks are required." }, 400);
      }
      if (payload.exceptions !== undefined && !Array.isArray(payload.exceptions)) {
        return jsonResponse({ error: "Accepted exceptions must be a list." }, 400);
      }
      next = signOffProfile(
        doc,
        {
          reviewer: payload.reviewer,
          checks: payload.checks as Partial<Record<ProfileReviewItem, unknown>>,
          ...(Array.isArray(payload.exceptions)
            ? {
                exceptions: payload.exceptions.filter(
                  (item): item is string => typeof item === "string",
                ),
              }
            : {}),
        },
        now,
      );
    } else {
      next = unpublishContent(doc);
    }
  } catch (error) {
    return jsonResponse(
      { error: error instanceof Error ? error.message : "Invalid request." },
      409,
    );
  }
  try {
    await putIfUnchanged(bucket, contentKey(profileId), JSON.stringify(next), docEtag);
  } catch (error) {
    if (error instanceof ConcurrentModificationError) {
      return jsonResponse({ error: error.message, code: "CONCURRENT_MODIFICATION" }, 409);
    }
    return storageFailure(error, `content ${action}`);
  }
  // Audit trail without content text.
  console.info("Portfolio content updated.", {
    profileId,
    action,
    publishedVersion: next.publishedVersion,
    historyEntries: next.history.length,
  });
  return jsonResponse({ document: next }, 200);
}

// ---------------------------------------------------------------------------
// Owner backup / restore of admin metadata (PORT-US-041).
// ---------------------------------------------------------------------------

async function handleBackupApi(request: Request, env: unknown): Promise<Response | null> {
  const path = normalizedPath(request);
  if (
    path !== "/api/admin/backup" &&
    path !== "/api/admin/backup/restore" &&
    path !== "/api/admin/storage" &&
    path !== "/api/admin/storage/migrate" &&
    path !== "/api/admin/storage/recovery"
  )
    return null;
  if (!(await isAdminAuthorized(request, env))) return privateNotFound();
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return privateNotFound();
  }
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return bucketNotConfigured();

  // Backups must never export a partially applied state. The explicit recovery
  // endpoint is the only route that reports/controls a pending journal directly.
  if (path !== "/api/admin/storage/recovery") {
    try {
      await recoverPendingStorageTransaction(bucket);
    } catch (error) {
      return storageFailure(error, "recover storage before backup operation");
    }
  }

  if (path === "/api/admin/storage/recovery" && request.method === "GET") {
    try {
      return jsonResponse(await storageRecoveryStatus(bucket), 200);
    } catch (error) {
      return storageFailure(error, "inspect storage recovery");
    }
  }
  if (path === "/api/admin/storage/recovery" && request.method === "POST") {
    const bounded = await limitRequestBody(request, 1024);
    if (bounded instanceof Response) return bounded;
    const payload = (await bounded.json().catch(() => null)) as { confirm?: unknown } | null;
    if (payload?.confirm !== "RECOVER") {
      return jsonResponse({ error: "Type RECOVER to confirm storage repair." }, 400);
    }
    try {
      const result = await recoverPendingStorageTransaction(bucket);
      return jsonResponse(
        { ...result, pending: (await storageRecoveryStatus(bucket)).pending },
        200,
      );
    } catch (error) {
      return storageFailure(error, "recover storage transaction");
    }
  }
  if (path === "/api/admin/backup" && request.method === "GET") {
    try {
      const backup = await createBackup(bucket);
      console.info("Portfolio admin backup exported.", {
        documents: Object.keys(backup.entries).length,
      });
      return jsonResponse(backup, 200, {
        "content-disposition": `attachment; filename="portfolio-admin-backup-${backup.exportedAt.slice(0, 10)}.json"`,
      });
    } catch (error) {
      return storageFailure(error, "export backup");
    }
  }
  if (path === "/api/admin/storage" && request.method === "GET") {
    return handleStorageMigration(request, env);
  }
  if (path === "/api/admin/storage/migrate" && request.method === "POST") {
    return handleStorageMigration(request, env);
  }
  if (path !== "/api/admin/backup/restore" || request.method !== "POST") return privateNotFound();
  const bounded = await limitRequestBody(request, MAX_BACKUP_BYTES);
  if (bounded instanceof Response) return bounded;
  const payload = (await bounded.json().catch(() => null)) as {
    confirm?: unknown;
    backup?: unknown;
  } | null;
  if (payload?.confirm !== "RESTORE") {
    return jsonResponse({ error: "Type RESTORE to confirm replacing current admin data." }, 400);
  }
  // Everything (documents, file keys, sizes, SHA-256) is validated before the first write.
  const validated = await validateBackup(payload.backup);
  if (!validated.ok) return jsonResponse({ error: validated.errors.join(" ") }, 400);
  const result = await restoreBackup(bucket, validated);
  if (!result.ok) {
    console.error("Portfolio admin restore failed.", { rolledBack: result.rolledBack });
    return jsonResponse(
      {
        error: result.rolledBack
          ? "Restore failed and every change was rolled back. Nothing was modified."
          : "Restore failed and could not be fully rolled back. Export a fresh backup and retry.",
        rolledBack: result.rolledBack,
      },
      500,
    );
  }
  console.info("Portfolio admin backup restored.", {
    keys: result.restored.length,
    files: validated.files.length,
  });
  return jsonResponse(
    {
      restored: result.restored,
      files: validated.files.length,
      missingFiles: validated.missingFiles,
    },
    200,
  );
}

/**
 * Storage adapters available to this runtime: the R2 binding (deployed or via the
 * platform proxy) and, in `vite dev` only, the local disk bucket.
 */
function availableStorageAdapters(
  env: unknown,
): Partial<Record<"r2" | "local-disk", PrivateBucket>> {
  const adapters: Partial<Record<"r2" | "local-disk", PrivateBucket>> = {};
  const r2 = (env as AdminEnv | undefined)?.RESUME_BUCKET;
  if (r2) adapters.r2 = r2;
  if (localDiskAllowed()) {
    localDevelopmentBucket ??= createLocalDiskBucket(
      process.env["PORTFOLIO_LOCAL_STORAGE_DIR"] || ".local-storage",
    );
    adapters["local-disk"] = localDevelopmentBucket;
  }
  return adapters;
}

async function handleStorageMigration(request: Request, env: unknown): Promise<Response> {
  const adapters = availableStorageAdapters(env);
  if (request.method === "GET") {
    return jsonResponse({ available: Object.keys(adapters) }, 200);
  }
  const bounded = await limitRequestBody(request, 1024);
  if (bounded instanceof Response) return bounded;
  const payload = (await bounded.json().catch(() => null)) as {
    from?: unknown;
    to?: unknown;
    confirm?: unknown;
  } | null;
  const from = payload?.from;
  const to = payload?.to;
  if (
    (from !== "r2" && from !== "local-disk") ||
    (to !== "r2" && to !== "local-disk") ||
    from === to
  ) {
    return jsonResponse({ error: "Choose two different storage adapters (r2, local-disk)." }, 400);
  }
  if (payload?.confirm !== "MIGRATE") {
    return jsonResponse({ error: "Type MIGRATE to confirm copying admin data." }, 400);
  }
  const source = adapters[from];
  const target = adapters[to];
  if (!source || !target) {
    return jsonResponse({ error: "Both storage adapters must be available in this runtime." }, 409);
  }
  try {
    await recoverPendingStorageTransaction(source);
    await recoverPendingStorageTransaction(target);
  } catch (error) {
    return storageFailure(error, "recover storage before migration");
  }
  const result = await migrateStorage(source, target);
  if (!result.ok) {
    return jsonResponse({ error: result.error, rolledBack: result.rolledBack ?? false }, 500);
  }
  console.info("Portfolio admin storage migrated.", {
    from,
    to,
    documents: result.documents,
    files: result.files,
  });
  return jsonResponse(result, 200);
}

/**
 * Person project pages render on the client from curated data plus CMS overrides,
 * so the HTML is always produced. Decide the HTTP status here: a slug that exists
 * in neither the curated data nor the published CMS projects (or is archived)
 * returns a real 404 for crawlers and direct loads.
 */
async function personProjectExists(
  path: string,
  env: unknown,
  readContent?: ScopedContentReader,
): Promise<boolean | null> {
  const personMatch = /^\/people\/([a-z]+)\/projects\/([a-z0-9][a-z0-9-]{0,79})$/.exec(path);
  const rootMatch = /^\/projects\/([a-z0-9][a-z0-9-]{0,79})$/.exec(path);
  if (!personMatch && !rootMatch) return null;
  const person = personMatch ? personMatch[1]! : "abhishek";
  const slug = personMatch ? personMatch[2]! : rootMatch![1]!;
  let archived = false;
  const bucket = resolvePrivateBucket(env);
  if (bucket && isContentProfileId(person)) {
    try {
      const content = publishedContent(
        await (readContent ?? ((id) => readContentDocument(bucket, id)))(person),
      );
      const edit = content?.projects?.find((project) => project.slug === slug);
      if (edit) {
        if (edit.archived) archived = true;
        else return true;
      }
    } catch {
      // Unreadable CMS content: fall back to curated data only.
    }
  }
  if (archived) return false;
  // Abhishek's root project pages use their own curated catalogue.
  if (!personMatch) return Boolean(getProject(slug));
  return Boolean(getPersonProject(person, slug));
}

/**
 * Central admin audit hook: every admin API mutation (any non-GET request under
 * /api/admin/) is recorded once, after the handler responds, with ids/actions/
 * status only. Audit failures are logged but never change the API response.
 */
async function auditAdminMutation(
  request: Request,
  env: unknown,
  response: Response,
  who: AdminActor,
  force = false,
): Promise<string | undefined> {
  const path = normalizedPath(request);
  if (!path.startsWith("/api/admin/")) return undefined;
  if (!force && ["GET", "HEAD", "OPTIONS"].includes(request.method)) return undefined;
  // Failed logins are rate-limited separately; only record successful sign-ins.
  if (path === "/api/admin/login" && response.status !== 200) return undefined;
  const bucket = resolvePrivateBucket(env);
  if (!bucket) return undefined;
  const { action, targets } = describeAdminAction(request.method, path);
  try {
    const entry = await appendAdminAudit(bucket, {
      actor: who.actor,
      ...(who.label ? { actorLabel: who.label } : {}),
      action,
      targets,
      status: response.status,
      outcome: response.status < 400 ? "success" : response.status < 500 ? "rejected" : "failed",
    });
    return entry.id;
  } catch (error) {
    console.error("Admin audit entry could not be written.", {
      action,
      reason: error instanceof Error ? error.message : "unknown",
    });
    return undefined;
  }
}

type WaitUntilContext = { waitUntil?: (promise: Promise<unknown>) => void } | undefined;

/** Run background work after the response when the platform allows it; otherwise fire and forget. */
function runInBackground(ctx: unknown, work: Promise<unknown>): void {
  const guarded = work.catch(() => undefined);
  const context = ctx as WaitUntilContext;
  if (typeof context?.waitUntil === "function") context.waitUntil(guarded);
}

/**
 * Report an admin action to ASAA (disabled unless ASAA_EVENTS_* are configured). Only metadata is
 * sent: event type, outcome, status, resource/profile ids and an opaque actor id.
 */
function reportAdminEvent(input: {
  request: Request;
  env: unknown;
  ctx: unknown;
  config: EventsConfig;
  path: string;
  status: number;
  who: AdminActor;
  auditId: string | undefined;
  ssoOutcome: SsoOutcome | undefined;
  /** Correlation id of the request (X-Request-ID); falls back to the request header. */
  requestId?: string | undefined;
}): void {
  const bucket = resolvePrivateBucket(input.env);
  if (!bucket) return;
  const { request, config, path, status, who, auditId, ssoOutcome } = input;
  if (!emissionAllowed()) return;
  let type: string;
  let severity: "info" | "warning" | "critical";
  let subject: string | undefined;
  let targets: string[] = [];
  const data: Record<string, unknown> = { status };
  if (ssoOutcome) {
    type = ssoOutcome.kind === "login" ? "portfolio.admin.login" : "portfolio.admin.login-failed";
    severity = ssoOutcome.kind === "login" ? "info" : "warning";
    data["method"] = "sso";
    if (ssoOutcome.kind === "login-failed") {
      // Callbacks without a valid signed transaction are noise anyone can generate: never reported.
      if (!ssoOutcome.provenTx) return;
      data["reason"] = ssoOutcome.reason.slice(0, 60);
    }
  } else {
    const classified = classifyAdminEvent({ method: request.method, path, status });
    if (!classified) return;
    // Only a real credential rejection is a login-failed event; throttled (429), unavailable (503)
    // or disabled (403) responses are never reported, and attempts are aggregated below.
    if (classified.type === "portfolio.admin.login-failed" && status !== 401) return;
    type = classified.type;
    severity = classified.severity;
    subject = classified.subject;
    targets = classified.targets;
    if (path === "/api/admin/login") data["method"] = "password";
  }
  if (type === "portfolio.admin.login-failed") {
    const aggregate = aggregateLoginFailure(
      request.headers.get("cf-connecting-ip")?.slice(0, 128) ?? "unknown",
    );
    if (!aggregate.report) return;
    data["attempts"] = aggregate.attempts;
  }
  data["outcome"] =
    ssoOutcome?.kind === "login-failed"
      ? "rejected"
      : status < 400
        ? "success"
        : status < 500
          ? "rejected"
          : "failed";
  if (targets.length) data["targets"] = targets;
  data["actor"] = who.actor;
  const envelope = buildEnvelope(config, {
    ...(auditId ? { id: auditId } : {}),
    type,
    severity,
    ...(subject ? { subject } : {}),
    correlationId: input.requestId ?? correlationRequestId(request.headers.get("x-request-id")),
    data,
  });
  runInBackground(
    input.ctx,
    (async () => {
      await enqueueEvent(bucket, envelope);
      await flushEvents(bucket, config);
    })(),
  );
}

let runtimeConfigChecked = false;

/**
 * One-time startup check of deployment configuration. Logs only the NAMES of
 * missing settings, never their values, and never blocks requests.
 */
function checkRuntimeConfig(env: unknown): void {
  if (runtimeConfigChecked) return;
  runtimeConfigChecked = true;
  const bindings = (env ?? {}) as Record<string, unknown>;
  const has = (name: string) => {
    const value =
      bindings[name] ?? (typeof process !== "undefined" ? process.env[name] : undefined);
    return typeof value === "string"
      ? value.trim().length > 0
      : value !== undefined && value !== null;
  };
  const optionalFeaturesUnavailable: string[] = [];
  const requiredDeploymentConfigMissing: string[] = [];
  if (!has("JARVIS_AI_URL") || !has("JARVIS_AI_KEY"))
    optionalFeaturesUnavailable.push("JARVIS_AI_URL/JARVIS_AI_KEY (live AI chat)");
  if (!import.meta.env["VITE_SITE_URL"])
    optionalFeaturesUnavailable.push("VITE_SITE_URL (canonical URLs, sitemap)");
  if (import.meta.env.PROD) {
    if (!has("RESUME_BUCKET"))
      requiredDeploymentConfigMissing.push("RESUME_BUCKET R2 binding (admin storage)");
    const sessionSecret =
      typeof bindings["PORTFOLIO_ADMIN_SESSION_SECRET"] === "string"
        ? (bindings["PORTFOLIO_ADMIN_SESSION_SECRET"] as string)
        : typeof process !== "undefined"
          ? (process.env["PORTFOLIO_ADMIN_SESSION_SECRET"] ?? "")
          : "";
    // The password is only required while the password form is available (it can be turned off once
    // SSO is configured).
    const passwordRequired = !(resolveOidcConfig(env) && !passwordLoginAllowed(env));
    const passwordLength =
      typeof bindings["PORTFOLIO_ADMIN_PASSWORD"] === "string"
        ? Array.from((bindings["PORTFOLIO_ADMIN_PASSWORD"] as string).trim()).length
        : typeof process !== "undefined"
          ? Array.from((process.env["PORTFOLIO_ADMIN_PASSWORD"] ?? "").trim()).length
          : 0;
    if (
      (passwordRequired && (!has("PORTFOLIO_ADMIN_PASSWORD") || passwordLength < 12)) ||
      new TextEncoder().encode(sessionSecret.trim()).byteLength < 32
    ) {
      requiredDeploymentConfigMissing.push(
        "PORTFOLIO_ADMIN_PASSWORD/PORTFOLIO_ADMIN_SESSION_SECRET (admin login; signing secret must be at least 32 bytes)",
      );
    }
  }
  if (has("OPENAI_API_KEY") && !has("PORTFOLIO_AI_ALLOW_PAID_FALLBACK")) {
    console.info("OPENAI_API_KEY is set but unused: paid fallback is not enabled.");
  }
  if (optionalFeaturesUnavailable.length) {
    console.info(
      "Optional portfolio features are not configured; only the listed features are unavailable.",
      {
        unavailable: optionalFeaturesUnavailable,
      },
    );
  }
  if (requiredDeploymentConfigMissing.length) {
    console.warn("Required production configuration is incomplete.", {
      missing: requiredDeploymentConfigMissing,
    });
  }
}

/**
 * Cloudflare bindings (RESUME_BUCKET, KV, secrets) reach this module in two ways. A raw Worker call passes
 * them as the second argument; the Nitro cloudflare-module preset (the production build) calls
 * `nitroApp.fetch(request)` with the request only and exposes the bindings on `request.runtime.cloudflare`
 * and `globalThis.__env__`. Without this fallback the deployed Worker saw no R2 binding at all.
 */
function resolveBindings(request: Request, env: unknown, ctx: unknown) {
  const runtime = (
    request as unknown as { runtime?: { cloudflare?: { env?: unknown; context?: unknown } } }
  ).runtime?.cloudflare;
  return {
    env: env ?? runtime?.env ?? (globalThis as { __env__?: unknown }).__env__,
    ctx: ctx ?? runtime?.context,
  };
}

/**
 * Public liveness/readiness probe. Returns enums only: no setting names, values, keys or counters
 * (the owner-only /api/admin/monitoring carries the detail). 200 when storage is reachable and the
 * required configuration is present, otherwise 503 so uptime checks and rollbacks can key off it.
 */
async function handleHealth(env: unknown, headOnly: boolean): Promise<Response> {
  const bindings = { ...(typeof process !== "undefined" ? process.env : {}), ...(env as object) };
  const config = checkDeploymentConfig(bindings as Record<string, unknown>);
  let storage: "ok" | "unavailable" | "not_configured" = "not_configured";
  const bucket = resolvePrivateBucket(env);
  if (bucket) {
    try {
      await bucket.get("private-admin/.health-probe");
      storage = "ok";
    } catch (error) {
      storage = "unavailable";
      logEvent("error", "health.storage_unreachable", { error });
    }
  }
  const healthy = storage === "ok" && config.ok;
  if (!healthy) logEvent("warn", "health.degraded", { storage, configOk: config.ok });
  const body = {
    status: healthy ? "ok" : "degraded",
    time: new Date().toISOString(),
    storage,
    config: config.ok ? "ok" : "incomplete",
  };
  return headOnly
    ? new Response(null, { status: healthy ? 200 : 503, headers: { "cache-control": "no-store" } })
    : jsonResponse(body, healthy ? 200 : 503);
}

export default {
  async fetch(request: Request, rawEnv?: unknown, rawCtx?: unknown) {
    const { env, ctx } = resolveBindings(request, rawEnv, rawCtx);
    checkRuntimeConfig(env);
    const method = request.method;
    if (normalizedPath(request) === "/api/health" && (method === "GET" || method === "HEAD")) {
      return handleHealth(env, method === "HEAD");
    }
    const auditRequest = new Request(request.url, { method });
    const requestPath = normalizedPath(request);
    // Resolve the actor before routing: logout-everywhere changes the epoch and would otherwise make
    // the acting session unreadable afterwards.
    const preActor =
      requestPath.startsWith("/api/admin/") && !["GET", "HEAD", "OPTIONS"].includes(method)
        ? await resolveAdminActor(request, env)
        : null;
    const response = await routeRequest(request, env, ctx);
    const securedResponse = isAdminPath(requestPath)
      ? withAdminSecurityHeaders(response, request.url)
      : withPublicSecurityHeaders(response, request.url);
    // Unauthenticated probes return a private 404 and are not worth an audit entry.
    if (securedResponse.status !== 404) {
      const ssoOutcome = ssoOutcomes.get(response);
      const who: AdminActor =
        ssoOutcome?.kind === "login"
          ? { actor: ssoOutcome.identity.sub, label: ssoOutcome.identity.username }
          : ssoOutcome?.kind === "login-failed"
            ? { actor: "anonymous" }
            : requestPath === "/api/admin/login"
              ? {
                  // Only a successful password login is the password admin; a rejected attempt has no
                  // identity at all.
                  actor:
                    securedResponse.status !== 200
                      ? "anonymous"
                      : adminAuthBypassed(env)
                        ? "local-dev"
                        : "password-admin",
                }
              : (preActor ?? { actor: "unknown" });
      const auditId = await auditAdminMutation(
        auditRequest,
        env,
        securedResponse,
        who,
        ssoOutcome?.kind === "login",
      );
      const eventsConfig = resolveEventsConfig(env);
      if (eventsConfig && requestPath.startsWith("/api/admin/")) {
        reportAdminEvent({
          request,
          env,
          ctx,
          config: eventsConfig,
          path: requestPath,
          status: securedResponse.status,
          who,
          auditId,
          ssoOutcome,
          requestId: securedResponse.headers.get("x-request-id") ?? undefined,
        });
      }
    }
    return securedResponse;
  },
};

/**
 * Apply the owner's currently published SEO title/description (and CMS-created project metadata) to
 * the server-rendered head. Returns null when nothing is published for the page, so the curated
 * defaults are served untouched and unpublished or draft values never appear.
 */
async function withPublishedSeo(
  response: Response,
  path: string,
  env: unknown,
  readContent?: ScopedContentReader,
): Promise<Response | null> {
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/html"))
    return null;
  const target = seoTargetForPath(path);
  const bucket = resolvePrivateBucket(env);
  if (!target || !bucket) return null;
  try {
    const published = publishedContent(
      await (readContent ?? ((id) => readContentDocument(bucket, id)))(target.profileId),
    );
    const siteName =
      target.profileId === "abhishek"
        ? "Guda Abhishek"
        : (getPersonPortfolio(target.profileId)?.name ?? "Portfolio");
    const values: SeoValues = { ...(publishedSeoFor(target, published, siteName) ?? {}) };
    if (target.projectSlug) {
      // An approved project image becomes the social image; pending or unpublished images never do.
      try {
        const images = (await readImageIndex(bucket)).filter(
          (item) =>
            item.status === "approved" &&
            item.profileId === target.profileId &&
            item.slot === "project" &&
            item.projectSlug === target.projectSlug,
        );
        const cover = images[images.length - 1];
        if (cover) {
          values.image = absoluteUrl(`/api/published-images/${cover.id}`, configuredSiteUrl());
          values.imageAlt = cover.alt;
        }
      } catch {
        // An unreadable image index only loses the social image; title and description still apply.
      }
    }
    if (!values.title && !values.description && !values.image) return null;
    const html = rewriteSeoHead(await response.clone().text(), values);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(html, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    // Unreadable CMS state: serve the curated head rather than failing the page.
    return null;
  }
}

/**
 * /sitemap.xml and /robots.txt are served here (not by the SSR routes) so the sitemap can use the
 * published CMS state: archived or unpublished projects are omitted, published additions listed.
 */
const USAGE_PROFILES: readonly string[] = ["abhishek", "ammu", "bava", "sai"];

/** Profile the chat request is scoped to, for usage counters only (defaults to the root profile). */
async function chatUsageProfile(request: Request): Promise<AiUsageProfile> {
  try {
    const payload = (await request.clone().json()) as { person?: unknown };
    if (typeof payload.person === "string" && USAGE_PROFILES.includes(payload.person)) {
      return payload.person as AiUsageProfile;
    }
  } catch {
    // Unparseable bodies are rejected by the chat route itself.
  }
  return "abhishek";
}

async function handleSeoRoutes(request: Request, env: unknown): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const path = normalizedPath(request);
  if (path !== "/sitemap.xml" && path !== "/robots.txt") return null;
  const siteUrl = configuredSiteUrl();
  const origin = siteUrl ?? new URL(request.url).origin;
  const cache = "public, max-age=300, must-revalidate";
  if (path === "/robots.txt") {
    return new Response(buildRobots(origin), {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": cache },
    });
  }
  const published: PublishedByProfile = {};
  const bucket = resolvePrivateBucket(env);
  if (bucket) {
    for (const profileId of ["abhishek", "ammu", "bava", "sai"] as const) {
      try {
        published[profileId] = publishedContent(await readContentDocument(bucket, profileId));
      } catch {
        // Unreadable CMS state: that profile falls back to its curated routes.
      }
    }
  }
  return new Response(buildSitemap(origin, published), {
    headers: { "content-type": "application/xml; charset=utf-8", "cache-control": cache },
  });
}

const MANIFEST_CACHE_MS = 20_000;
const manifestReadCache = new WeakMap<
  object,
  { at: number; storage: CheckState; asaaEvents: CheckState }
>();

/**
 * GET/HEAD /.well-known/asaa-service: unauthenticated, secret-free ASAA service manifest (contract v1).
 * Storage is probed with one read of a key that never exists (no writes); the AI check only inspects
 * configuration and never calls the gateway.
 */
async function handleServiceManifest(
  request: Request,
  env: unknown,
  ctx: unknown,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (normalizedPath(request) !== "/.well-known/asaa-service") return null;
  const bucket = resolvePrivateBucket(env);
  const eventsConfig = resolveEventsConfig(env);
  // Unauthenticated probes must not hit storage every time: the storage and event-outbox reads are
  // cached per bucket for 20 s (a clock that moved backwards invalidates the entry).
  const cacheKey = bucket as object | undefined;
  const cached = cacheKey ? manifestReadCache.get(cacheKey) : undefined;
  const age = cached ? Date.now() - cached.at : -1;
  let storage: CheckState;
  let asaaEvents: CheckState;
  if (cached && age >= 0 && age < MANIFEST_CACHE_MS) {
    ({ storage, asaaEvents } = cached);
  } else {
    storage = "disabled";
    if (bucket) {
      try {
        await bucket.get("private-admin/.health-probe");
        storage = "ok";
      } catch {
        storage = "down";
      }
    }
    asaaEvents = await eventsCheck(bucket, eventsConfig);
    if (cacheKey) manifestReadCache.set(cacheKey, { at: Date.now(), storage, asaaEvents });
  }
  const bindings = (env ?? {}) as Record<string, unknown>;
  const ai: CheckState = resolveAiProvider(
    aiEnvFrom(bindings, typeof process !== "undefined" ? process.env : undefined),
  )
    ? "ok"
    : "disabled";
  const environment =
    bindings["ENVIRONMENT"] ??
    (typeof process !== "undefined" ? process.env["ENVIRONMENT"] : undefined);
  // ASAA polls this endpoint, so it also retries any queued events (no separate cron required).
  if (eventsConfig && bucket && probeFlushDue())
    runInBackground(ctx, flushEvents(bucket, eventsConfig));
  const manifest = buildServiceManifest({
    version: typeof __PORTFOLIO_VERSION__ !== "undefined" ? __PORTFOLIO_VERSION__ : undefined,
    commit: typeof __PORTFOLIO_BUILD_COMMIT__ !== "undefined" ? __PORTFOLIO_BUILD_COMMIT__ : null,
    environment,
    storage,
    ai,
    asaaEvents,
  });
  return jsonResponse(manifest, 200, { "cache-control": "no-store" });
}

/**
 * ASAA correlation contract (E2:D0.4): every response carries X-Request-ID. A valid incoming value is
 * reused, otherwise one is generated, and the same id is placed on the request the handlers see so
 * the AI provider call and any ASAA event raised by this request carry it too. Immutable static
 * assets (cache-control: immutable) are left untouched so a per-request id never lands in a cache.
 */
async function routeRequest(request: Request, env: unknown, ctx: unknown): Promise<Response> {
  const incoming = request.headers.get("x-request-id");
  const requestId = correlationRequestId(incoming);
  let correlated = request;
  if (incoming !== requestId) {
    const headers = new Headers(request.headers);
    headers.set("x-request-id", requestId);
    correlated = requestWithHeaders(request, headers);
  }
  const response = await routeRequestInner(correlated, env, ctx);
  if ((response.headers.get("cache-control") ?? "").toLowerCase().includes("immutable")) {
    return response;
  }
  const wrapped = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  wrapped.headers.set("x-request-id", requestId);
  const sso = ssoOutcomes.get(response);
  if (sso) ssoOutcomes.set(wrapped, sso);
  return wrapped;
}

async function routeRequestInner(request: Request, env: unknown, ctx: unknown): Promise<Response> {
  {
    const path = normalizedPath(request);
    const seoResponse = await handleSeoRoutes(request, env);
    if (seoResponse) return seoResponse;
    const manifestResponse = await handleServiceManifest(request, env, ctx);
    if (manifestResponse) return manifestResponse;
    const isAdmin = isAdminPath(path);
    // Central CSRF guard (defence in depth over the per-handler checks): every state-changing
    // request to an admin page or API must carry an Origin equal to the request origin and
    // must not be flagged cross-site by the browser.
    if (isAdmin && !["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const origin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      if (!origin || origin !== new URL(request.url).origin || site === "cross-site") {
        return privateNotFound();
      }
    }
    const authResponse = await handleAdminAuth(request, env);
    if (authResponse) return authResponse;
    // One authorization boundary for every admin page and API (resumes, images, content, personas,
    // backup, monitoring, cleanup): nothing below runs for an unauthenticated admin request, so a
    // handler cannot answer before auth (for example with a storage-not-configured error).
    if (isAdmin && path !== "/admin/login" && !(await isAdminAuthorized(request, env))) {
      return privateNotFound();
    }
    const resumeResponse = await handleResumeApi(request, env);
    if (resumeResponse) return resumeResponse;
    const monitoringResponse = await handleMonitoringApi(request, env);
    if (monitoringResponse) return monitoringResponse;
    const personaResponse = await handlePersonaApi(request, env);
    if (personaResponse) return personaResponse;
    const aiDraftResponse = await handleAiDraftApi(request, env);
    if (aiDraftResponse) return aiDraftResponse;
    const contentResponse = await handleContentApi(request, env);
    if (contentResponse) return contentResponse;
    const backupResponse = await handleBackupApi(request, env);
    if (backupResponse) return backupResponse;
    try {
      const imageResponse = await handlePortfolioImageApi(request, env);
      if (imageResponse) return imageResponse;
    } catch (error) {
      // Keep image API failures inside the API boundary so the admin UI receives
      // a JSON response instead of an opaque framework-generated HTTP 500.
      console.error("Portfolio image API request failed.", error);
      const message = error instanceof Error ? error.message : "Unknown image storage error.";
      return jsonResponse(
        {
          error: "The image operation failed on the server.",
          ...(import.meta.env.DEV === true ? { detail: message } : {}),
        },
        500,
      );
    }

    // Admin routes remain protected by default. For local testing only, set
    // PORTFOLIO_ADMIN_AUTH_BYPASS=true with NODE_ENV other than production.
    if (isAdmin && path !== "/admin/login" && !(await isAdminAuthorized(request, env))) {
      return privateNotFound();
    }
    if (isAdmin && path === "/admin/login" && request.method !== "GET") {
      return privateNotFound();
    }

    if (path === "/api/chat" && request.method === "POST") {
      // Per-client throttle so the public chat cannot be used to drain the owner's gateway.
      // Cloudflare always supplies cf-connecting-ip; local development does not, and is exempt.
      const clientIp = request.headers.get("cf-connecting-ip");
      if (clientIp) {
        const limiter = resolveChatLimiter(env);
        const key = `chat:${clientIp.slice(0, 128)}`;
        try {
          const state = await limiter.check(key);
          if (!state.allowed) {
            return jsonResponse(
              { error: "Too many chat requests. Please wait a few minutes." },
              429,
              {
                "retry-after": String(state.retryAfterSeconds),
              },
            );
          }
          await limiter.recordFailure(key);
        } catch (error) {
          // Never block chat because the throttle store failed; chat falls back to per-isolate state.
          console.error("Chat throttle unavailable.", error);
        }
      }
      const contextualRequest = await attachPublishedResumeContext(request, env);
      if (contextualRequest instanceof Response) return contextualRequest;
      request = contextualRequest;
      const aiEnv = aiEnvFrom(env, typeof process !== "undefined" ? process.env : undefined);
      const usageBucket = resolvePrivateBucket(env);
      const tracker = usageTrackerFor(usageBucket);
      const usageProfile = await chatUsageProfile(request);
      if (tracker && resolveAiProvider(aiEnv)) {
        const budget = await tracker.checkBudget(
          parseDailyLimit(aiEnv["PORTFOLIO_AI_DAILY_LIMIT"]),
        );
        if (!budget.allowed) {
          runInBackground(
            ctx,
            tracker.record({ profile: usageProfile, outcome: "budget_exhausted" }) ??
              Promise.resolve(),
          );
          return jsonResponse(
            {
              error:
                "Live AI has reached its daily limit. Profile answers are still available; live AI returns tomorrow.",
              code: "AI_DAILY_LIMIT",
            },
            429,
            { "retry-after": String(budget.retryAfterSeconds) },
          );
        }
      }
      if (tracker) {
        const configured = !!resolveAiProvider(aiEnv);
        try {
          const chatResponse = await (await getServerEntry()).fetch(request, env, ctx);
          runInBackground(
            ctx,
            tracker.record({
              profile: usageProfile,
              outcome: outcomeForChatStatus(chatResponse.status, configured),
            }) ?? Promise.resolve(),
          );
          return await normalizeCatastrophicSsrResponse(chatResponse);
        } catch (error) {
          runInBackground(
            ctx,
            tracker.record({ profile: usageProfile, outcome: "upstream_error" }) ??
              Promise.resolve(),
          );
          throw error;
        }
      }
    }

    try {
      const handler = await getServerEntry();
      const response = await normalizeCatastrophicSsrResponse(
        await handler.fetch(request, env, ctx),
      );
      const scopedBucket = resolvePrivateBucket(env);
      const readContent = scopedBucket ? createScopedContentReader(scopedBucket) : undefined;
      if (request.method === "GET" && response.status === 200) {
        const exists = await personProjectExists(path, env, readContent);
        if (exists === false) {
          return new Response(response.body, {
            status: 404,
            statusText: "Not Found",
            headers: response.headers,
          });
        }
      }
      if (!isAdmin && request.method === "GET" && response.status === 200) {
        const seoResponse = await withPublishedSeo(response, path, env, readContent);
        if (seoResponse) return seoResponse;
      }
      return isAdmin ? withNoindex(response) : response;
    } catch (error) {
      logEvent("error", "request.unhandled", { method: request.method, path, error });
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  }
}
