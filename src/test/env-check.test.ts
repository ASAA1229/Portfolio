// @vitest-environment node
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { checkDeploymentConfig } from "@/lib/env-check";

const good = {
  PORTFOLIO_ADMIN_PASSWORD: "x".repeat(14),
  PORTFOLIO_ADMIN_SESSION_SECRET: "s".repeat(40),
};

describe("deployment config check", () => {
  it("flags missing/weak admin secrets by name only", () => {
    const report = checkDeploymentConfig({ PORTFOLIO_ADMIN_PASSWORD: "short" });
    expect(report.ok).toBe(false);
    expect(report.missing.join(" ")).toContain("PORTFOLIO_ADMIN_PASSWORD");
    expect(report.missing.join(" ")).toContain("PORTFOLIO_ADMIN_SESSION_SECRET");
    expect(JSON.stringify(report)).not.toContain("short");
  });
  it("passes with strong secrets and lists optional features separately", () => {
    const report = checkDeploymentConfig(good);
    expect(report.ok).toBe(true);
    expect(report.optionalUnavailable.length).toBeGreaterThan(0);
  });
  it("requires the R2 binding only when asked and rejects partial SSO", () => {
    expect(checkDeploymentConfig(good, { requireBucket: true }).missing[0]).toContain(
      "RESUME_BUCKET",
    );
    expect(checkDeploymentConfig({ ...good, PORTFOLIO_OIDC_ISSUER: "https://x" }).ok).toBe(false);
  });
  it("check-env script exits non-zero when config is missing", () => {
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, ["scripts/check-env.mjs"], {
        env: { PATH: process.env["PATH"] ?? "", ...env },
        encoding: "utf8",
      });
    const bad = run({});
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("PORTFOLIO_ADMIN_SESSION_SECRET");
    expect(run(good).status).toBe(0);
  });
});
