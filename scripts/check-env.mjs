#!/usr/bin/env node
/**
 * Fails clearly (exit 1) when required deployment configuration is missing. Reads process.env only
 * (load your own .env.local into the shell first); prints setting NAMES, never values.
 * Usage: node scripts/check-env.mjs
 */
import { checkDeploymentConfig } from "../src/lib/env-check.ts";

const report = checkDeploymentConfig(process.env);
for (const item of report.optionalUnavailable) console.log(`optional, not configured: ${item}`);
if (!report.ok) {
  console.error("Required configuration is missing or invalid:");
  for (const item of report.missing) console.error(`  - ${item}`);
  console.error("See .env.example for every setting the application reads.");
  process.exit(1);
}
console.log("Required configuration present.");
