// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/** Release artifact provenance: checksums plus build metadata, using the real integrity script. */
const script = path.resolve(__dirname, "../../scripts/artifact-integrity.mjs");
const dir = mkdtempSync(path.join(os.tmpdir(), "prov-"));
const out = path.join(dir, "out");
const archive = path.join(dir, "build.tar.gz");
const manifest = path.join(dir, "manifest.json");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const env = {
  ...process.env,
  PROJECT_NAME: "portfolio",
  GIT_COMMIT: SHA,
  BUILD_NUMBER: "42",
  BUILD_REPOSITORY: "ASAA1229/Portfolio",
  GITHUB_REPOSITORY: "ASAA1229/Portfolio",
  BUILD_BRANCH: "new",
  GITHUB_ACTIONS: "true",
  BUILD_WORKFLOW: "test",
  BUILD_RUN_ID: "1",
  BUILD_RUN_URL: "https://example.invalid/run/1",
  REQUIRE_BUILD_PROVENANCE: "true",
};
const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("release artifact provenance", () => {
  it("records commit, build number, repository and per-file SHA-256 in the manifest", () => {
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "a.txt"), "alpha");
    writeFileSync(path.join(out, "b.txt"), "beta");
    writeFileSync(archive, "archive-bytes");
    const created = run("create", out, manifest, archive);
    expect(created.status, created.stderr).toBe(0);
    const m = JSON.parse(readFileSync(manifest, "utf8"));
    expect(m.source).toMatchObject({ gitCommit: SHA, buildNumber: "42" });
    expect(m.ci).toMatchObject({ repository: "ASAA1229/Portfolio", branch: "new" });
    expect(m.releaseIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(m.files.map((f: { path: string }) => f.path)).toEqual(
      expect.arrayContaining(["a.txt", "b.txt"]),
    );
    for (const f of m.files) expect(f.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(run("verify", out, manifest, archive).status).toBe(0);
  });

  it("detects a modified file, a changed archive and a tampered build identity", () => {
    writeFileSync(path.join(out, "a.txt"), "alpha-TAMPERED");
    expect(run("verify", out, manifest, archive).status).not.toBe(0);
    writeFileSync(path.join(out, "a.txt"), "alpha");
    expect(run("verify", out, manifest, archive).status).toBe(0);

    writeFileSync(archive, "different-archive");
    expect(run("verify", out, manifest, archive).status).not.toBe(0);
    writeFileSync(archive, "archive-bytes");

    const m = JSON.parse(readFileSync(manifest, "utf8"));
    m.source.gitCommit = "f".repeat(40);
    const forged = path.join(dir, "forged.json");
    writeFileSync(forged, JSON.stringify(m));
    expect(run("verify", out, forged, archive).status).not.toBe(0);
  });

  it("refuses to create a manifest without provenance when it is required", () => {
    const result = spawnSync(process.execPath, [script, "create", out, manifest, archive], {
      env: { ...env, GIT_COMMIT: "", GITHUB_SHA: "", BUILD_NUMBER: "" },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
  });

  it("hashes and verifies the archive checksum file", () => {
    const sum = path.join(dir, "build.tar.gz.sha256");
    expect(run("hash", archive, sum).status).toBe(0);
    expect(run("verify-hash", archive, sum).status).toBe(0);
    writeFileSync(archive, "changed");
    expect(run("verify-hash", archive, sum).status).not.toBe(0);
  });
});
