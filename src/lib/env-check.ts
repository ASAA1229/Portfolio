/**
 * Deployment configuration check shared by the runtime health endpoint and `npm run check:env`.
 * Pure and dependency-free (Node can load it directly). Reports setting NAMES only, never values.
 */
export type ConfigEnv = Record<string, unknown>;

export interface ConfigReport {
  ok: boolean;
  /** Required settings that are absent or too weak; the deployment must not go live until fixed. */
  missing: string[];
  /** Optional features that are simply not configured. */
  optionalUnavailable: string[];
}

const present = (env: ConfigEnv, name: string) => {
  const value = env[name];
  return typeof value === "string" ? value.trim().length > 0 : value != null;
};

/**
 * `requireBucket` is true for hosted deployments (the RESUME_BUCKET R2 binding is a Worker binding, so
 * the Node-side `check:env` script leaves it to `deploy:dry-run`, which validates wrangler.jsonc).
 */
export function checkDeploymentConfig(
  env: ConfigEnv,
  options: { requireBucket?: boolean } = {},
): ConfigReport {
  const missing: string[] = [];
  const optionalUnavailable: string[] = [];
  const ssoSet = [
    "PORTFOLIO_OIDC_ISSUER",
    "PORTFOLIO_OIDC_CLIENT_ID",
    "PORTFOLIO_OIDC_CLIENT_SECRET",
  ];
  const ssoComplete = ssoSet.every((name) => present(env, name));
  const passwordLoginOff = String(env["PORTFOLIO_ADMIN_PASSWORD_LOGIN"] ?? "").trim() === "false";

  if (options.requireBucket && !present(env, "RESUME_BUCKET")) {
    missing.push("RESUME_BUCKET (R2 binding)");
  }
  if (!(ssoComplete && passwordLoginOff)) {
    const password = String(env["PORTFOLIO_ADMIN_PASSWORD"] ?? "").trim();
    if (Array.from(password).length < 12) {
      missing.push("PORTFOLIO_ADMIN_PASSWORD (required, at least 12 characters)");
    }
  }
  const secret = String(env["PORTFOLIO_ADMIN_SESSION_SECRET"] ?? "").trim();
  if (new TextEncoder().encode(secret).byteLength < 32) {
    missing.push("PORTFOLIO_ADMIN_SESSION_SECRET (required, at least 32 bytes)");
  }
  if (ssoSet.some((name) => present(env, name)) && !ssoComplete) {
    missing.push("PORTFOLIO_OIDC_ISSUER/CLIENT_ID/CLIENT_SECRET (set all three or none)");
  }
  if (!present(env, "JARVIS_AI_URL") || !present(env, "JARVIS_AI_KEY")) {
    optionalUnavailable.push("JARVIS_AI_URL/JARVIS_AI_KEY (live AI chat)");
  }
  if (!present(env, "VITE_SITE_URL")) {
    optionalUnavailable.push("VITE_SITE_URL (canonical URLs, sitemap)");
  }
  return { ok: missing.length === 0, missing, optionalUnavailable };
}
