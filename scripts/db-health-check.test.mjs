import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("database health check does not require PostgreSQL when no URL is configured", () => {
  const result = spawnSync(process.execPath, ["scripts/db-health-check.mjs"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, PORTFOLIO_DATABASE_URL: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { status: "ok", postgres: "not_configured" });
});

test("database health failures do not expose connection details", () => {
  const result = spawnSync(process.execPath, ["scripts/db-health-check.mjs"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      PORTFOLIO_DATABASE_URL: "postgresql://health-probe:sentinel@127.0.0.1:1/portfolio",
    },
  });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).status, "degraded");
  assert.doesNotMatch(result.stdout, /health-probe|sentinel|postgresql:\/\//);
});
