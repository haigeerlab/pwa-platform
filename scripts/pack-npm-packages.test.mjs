import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PUBLIC_PACKAGES } from "./public-packages.mjs";
import { packPublicPackages, parsePackArgs, verifyWorkspaceVersions } from "./pack-npm-packages.mjs";

test("parsePackArgs validates version and out-dir", () => {
  assert.deepEqual(
    parsePackArgs(["--version", "0.4.4", "--commit-sha", "abc123", "--out-dir", "release-tarballs"]),
    { version: "0.4.4", commitSha: "abc123", outDir: "release-tarballs" },
  );
  assert.throws(() => parsePackArgs(["--version", "bad", "--out-dir", "out"]), /Invalid or missing --version/);
  assert.throws(() => parsePackArgs(["--version", "0.4.4"]), /Missing --out-dir/);
});

test("verifyWorkspaceVersions checks all 10 public packages and rejects drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwa-pack-ver-"));
  try {
    for (const name of PUBLIC_PACKAGES) {
      mkdirSync(join(dir, "packages", name), { recursive: true });
      writeFileSync(
        join(dir, "packages", name, "package.json"),
        JSON.stringify({ name: `@pwa-platform/${name}`, version: name === "react" ? "0.4.3" : "0.4.4" }),
      );
    }
    assert.throws(() => verifyWorkspaceVersions("0.4.4", dir), /@pwa-platform\/react version is 0.4.3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packPublicPackages creates manifest with sha256 for all 10 packages", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwa-pack-out-"));
  try {
    for (const name of PUBLIC_PACKAGES) {
      mkdirSync(join(dir, "packages", name), { recursive: true });
      writeFileSync(
        join(dir, "packages", name, "package.json"),
        JSON.stringify({ name: `@pwa-platform/${name}`, version: "0.4.4" }),
      );
    }
    const manifest = packPublicPackages({
      version: "0.4.4",
      commitSha: "deadbeef",
      outDir: "out",
      repoRoot: dir,
      runPack: (name, destDir) => {
        writeFileSync(join(destDir, `pwa-platform-${name}-0.4.4.tgz`), `tgz-${name}`);
      },
    });
    assert.equal(manifest.version, "0.4.4");
    assert.equal(manifest.commitSha, "deadbeef");
    assert.equal(manifest.packages.length, 10);
    assert.equal(existsSync(join(dir, "out", "manifest.json")), true);
    const written = JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8"));
    assert.equal(written.packages[0].sha256.length, 64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
