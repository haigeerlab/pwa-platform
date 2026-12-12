import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  ALL_PUBLIC_PACKAGES,
  PACKAGE_LAYERS,
  buildPackumentUrl,
  parseArgs,
  publishLayers,
  verifyManifestChecksums,
} from "./publish-npm-packages.mjs";

function createMiniTgz(pkgJsonObject) {
  const content = Buffer.from(JSON.stringify(pkgJsonObject));
  const header = Buffer.alloc(512, 0);
  header.write("package/package.json", 0, "utf8");
  header.write("0000644\0", 100, "utf8");
  header.write("0000000\0", 108, "utf8");
  header.write("0000000\0", 116, "utf8");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
  header.write("00000000000\0", 136, "utf8");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "utf8");
  header.write("ustar\0", 257, "utf8");
  header.write("00", 263, "utf8");
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512, 0);
  const eof = Buffer.alloc(1024, 0);
  return gzipSync(Buffer.concat([header, content, padding, eof]));
}

function createTarballFixture(version, commitSha = "abc123") {
  const dir = mkdtempSync(join(tmpdir(), "pwa-pub-manifest-"));
  const entries = ALL_PUBLIC_PACKAGES.map((name) => {
    const filename = `pwa-platform-${name}-${version}.tgz`;
    const body = createMiniTgz({ name: `@pwa-platform/${name}`, version });
    writeFileSync(join(dir, filename), body);
    const sha256 = createHash("sha256").update(body).digest("hex");
    return { name, npmName: `@pwa-platform/${name}`, filename, sha256 };
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version, commitSha, packages: entries }, null, 2));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("parseArgs validates semver, tag, prerelease guard, and tarball-dir", () => {
  assert.deepEqual(
    parseArgs(["--version", "0.4.4", "--tag", "latest", "--tarball-dir", "dist-tgz", "--expected-commit-sha", "abc"]),
    {
      dryRun: false,
      pollAttempts: 36,
      pollIntervalMs: 10_000,
      deadlineMs: 24 * 60 * 1000,
      version: "0.4.4",
      tag: "latest",
      tarballDir: "dist-tgz",
      expectedCommitSha: "abc",
    },
  );
  assert.throws(
    () => parseArgs(["--version", "0.4.4-next.1", "--tag", "latest", "--tarball-dir", "dist-tgz"]),
    /Prerelease version .* cannot be published with --tag latest/,
  );
  assert.throws(
    () => parseArgs(["--version", "bad", "--tag", "next", "--tarball-dir", "dist-tgz"]),
    /Invalid or missing --version/,
  );
  assert.throws(
    () => parseArgs(["--version", "0.4.4", "--tag", "beta", "--tarball-dir", "dist-tgz"]),
    /Invalid or missing --tag/,
  );
});

test("verifyManifestChecksums verifies checksums, commitSha, and internal package metadata", () => {
  const fixture = createTarballFixture("0.4.4", "sha-ok");
  try {
    const tarballs = verifyManifestChecksums({
      tarballDir: fixture.dir,
      version: "0.4.4",
      expectedCommitSha: "sha-ok",
    });
    assert.equal(tarballs.size, 10);

    assert.throws(
      () => verifyManifestChecksums({ tarballDir: fixture.dir, version: "0.4.4", expectedCommitSha: "other" }),
      /Manifest commitSha sha-ok does not match expected other/,
    );

    // Swap internal package.json name while keeping matching sha256 to prove internal archive identity is checked.
    const wrongPkg = createMiniTgz({ name: "@pwa-platform/wrong", version: "0.4.4" });
    const vitePath = join(fixture.dir, "pwa-platform-vite-0.4.4.tgz");
    writeFileSync(vitePath, wrongPkg);
    const manifestPath = join(fixture.dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.packages.find((p) => p.name === "vite").sha256 = createHash("sha256").update(wrongPkg).digest("hex");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(
      () => verifyManifestChecksums({ tarballDir: fixture.dir, version: "0.4.4" }),
      /contains @pwa-platform\/wrong@0\.4\.4, expected @pwa-platform\/vite@0\.4\.4/,
    );

    writeFileSync(vitePath, Buffer.from("tampered"));
    assert.throws(
      () => verifyManifestChecksums({ tarballDir: fixture.dir, version: "0.4.4" }),
      /SHA-256 mismatch/,
    );
  } finally {
    fixture.cleanup();
  }
});

test("verifyManifestChecksums resolves relative tarballDir to absolute paths so npm never treats owner/repo as GitHub shorthand", () => {
  const fixture = createTarballFixture("0.4.4-next.1");
  const prevCwd = process.cwd();
  try {
    process.chdir(dirname(fixture.dir));
    const tarballs = verifyManifestChecksums({
      tarballDir: basename(fixture.dir),
      version: "0.4.4-next.1",
    });
    assert.equal(tarballs.size, 10);
    for (const filePath of tarballs.values()) {
      assert.equal(isAbsolute(filePath), true, `Expected absolute path, got ${filePath}`);
    }
  } finally {
    process.chdir(prevCwd);
    fixture.cleanup();
  }
});

test("buildPackumentUrl appends cache-busting query param to bypass edge CDN TTL", () => {
  assert.equal(
    buildPackumentUrl("@pwa-platform/contracts", 123456),
    "https://registry.npmjs.org/@pwa-platform/contracts?_=123456",
  );
});

test("publishLayers enforces 6-layer order, verifies skipped packages, and polls concurrently", async () => {
  const tarballs = new Map(ALL_PUBLIC_PACKAGES.map((name) => [name, `/tmp/${name}.tgz`]));
  const published = new Set(["contracts"]);
  const visibilityChecks = new Map();
  const events = [];

  const fetchPackument = async (npmName) => {
    const shortName = npmName.replace("@pwa-platform/", "");
    if (!published.has(shortName)) {
      return { "dist-tags": { latest: "0.4.3", next: "0.1.0-beta.2" }, versions: {} };
    }
    if (shortName === "contracts") {
      return {
        "dist-tags": { latest: "0.4.3", next: "0.4.4" },
        versions: { "0.4.4": { dist: { tarball: `https://registry.npmjs.org/${npmName}/-/contracts-0.4.4.tgz` } } },
      };
    }
    const count = (visibilityChecks.get(npmName) ?? 0) + 1;
    visibilityChecks.set(npmName, count);
    if (count < 3) {
      return { "dist-tags": { latest: "0.4.3", next: "0.1.0-beta.2" }, versions: {} };
    }
    return {
      "dist-tags": { latest: "0.4.3", next: "0.4.4" },
      versions: {
        "0.4.4": {
          dist: { tarball: `https://registry.npmjs.org/${npmName}/-/${shortName}-0.4.4.tgz` },
        },
      },
    };
  };

  const exec = (args) => {
    if (args[0] === "publish") {
      const pkg = args[1].replace(/^\/tmp\/|\.tgz$/g, "");
      events.push(`publish:${pkg}`);
      assert.equal(args.includes("--provenance"), true);
      published.add(pkg);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected npm invocation: ${args.join(" ")}`);
  };

  const results = await publishLayers({
    version: "0.4.4",
    tag: "next",
    tarballs,
    dryRun: false,
    pollAttempts: 5,
    pollIntervalMs: 0,
    exec,
    fetchPackument,
    fetchHead: async (url) => {
      events.push(`head:${url}`);
      return true;
    },
    sleep: async () => {},
    log: () => {},
  });

  assert.equal(results[0].status, "skipped");
  assert.equal(results.filter((r) => r.status === "published").length, 9);
  assert.equal(events.includes("head:https://registry.npmjs.org/@pwa-platform/contracts/-/contracts-0.4.4.tgz"), true);

  const firstLayer3Publish = events.indexOf("publish:sw-runtime");
  const layer2Heads = PACKAGE_LAYERS[1].map((name) =>
    events.findIndex((entry) => entry.startsWith(`head:https://registry.npmjs.org/@pwa-platform/${name}/`)),
  );
  for (const idx of layer2Heads) {
    assert.ok(idx !== -1 && idx < firstLayer3Publish, "Layer 2 must be HTTP 200 before Layer 3 publishes");
  }
});

test("publishLayers rejects resume when skipped package lacks target dist-tag, and dry-run runs all 10 even if published", async () => {
  const tarballs = new Map(ALL_PUBLIC_PACKAGES.map((name) => [name, `/tmp/${name}.tgz`]));

  const dryResults = await publishLayers({
    version: "0.4.4-next.1",
    tag: "next",
    tarballs,
    dryRun: true,
    exec: (args) => {
      assert.equal(args.includes("--dry-run"), true);
      assert.equal(args.includes("--provenance"), false);
      return { status: 0, stdout: "", stderr: "" };
    },
    fetchPackument: async () => ({
      "dist-tags": { next: "0.4.4-next.1" },
      versions: { "0.4.4-next.1": { dist: { tarball: "https://registry.npmjs.org/x.tgz" } } },
    }),
    fetchHead: async () => true,
    log: () => {},
  });
  assert.equal(dryResults.length, 10);
  assert.equal(dryResults.every((r) => r.status === "dry-run"), true);

  // Skipped package missing expected dist-tag must block layer 2
  await assert.rejects(
    () =>
      publishLayers({
        version: "0.4.4",
        tag: "latest",
        tarballs,
        dryRun: false,
        pollAttempts: 1,
        pollIntervalMs: 0,
        exec: () => {
          throw new Error("Should not publish Layer 1 or Layer 2 when Layer 1 tag is missing");
        },
        fetchPackument: async () => ({
          "dist-tags": { latest: "0.4.3", next: "0.4.4" },
          versions: { "0.4.4": { dist: { tarball: "https://registry.npmjs.org/x.tgz" } } },
        }),
        fetchHead: async () => true,
        sleep: async () => {},
        log: () => {},
      }),
    /Timed out waiting for Layer 1 packages/,
  );
});
