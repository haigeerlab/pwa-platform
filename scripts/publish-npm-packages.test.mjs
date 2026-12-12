import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import {
  ALL_PUBLIC_PACKAGES,
  PACKAGE_LAYERS,
  buildPackumentUrl,
  parseArgs,
  publishLayers,
  verifyManifestChecksums,
} from "./publish-npm-packages.mjs";

function createTarballFixture(version) {
  const dir = mkdtempSync(join(tmpdir(), "pwa-pub-manifest-"));
  const entries = ALL_PUBLIC_PACKAGES.map((name) => {
    const filename = `pwa-platform-${name}-${version}.tgz`;
    const body = Buffer.from(`fixture-tarball-${name}-${version}`);
    writeFileSync(join(dir, filename), body);
    const sha256 = createHash("sha256").update(body).digest("hex");
    return { name, npmName: `@pwa-platform/${name}`, filename, sha256 };
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version, packages: entries }, null, 2));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("parseArgs validates semver, tag, prerelease guard, and tarball-dir", () => {
  assert.deepEqual(
    parseArgs(["--version", "0.4.4", "--tag", "latest", "--tarball-dir", "dist-tgz"]),
    {
      dryRun: false,
      pollAttempts: 36,
      pollIntervalMs: 10_000,
      version: "0.4.4",
      tag: "latest",
      tarballDir: "dist-tgz",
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

test("verifyManifestChecksums verifies all 10 tarballs and rejects tampering", () => {
  const fixture = createTarballFixture("0.4.4");
  try {
    const tarballs = verifyManifestChecksums({ tarballDir: fixture.dir, version: "0.4.4" });
    assert.equal(tarballs.size, 10);

    writeFileSync(join(fixture.dir, "pwa-platform-vite-0.4.4.tgz"), Buffer.from("tampered"));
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

test("publishLayers enforces 6-layer order, idempotency, and async visibility polling", async () => {
  const tarballs = new Map(ALL_PUBLIC_PACKAGES.map((name) => [name, `/tmp/${name}.tgz`]));
  const published = new Set(["contracts"]); // Layer 1 already published -> resume from Layer 2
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
    // Simulate stale CDN / async npm processing: first 2 polls return old tags/missing version, 3rd propagates.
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

  // Confirm Layer 2 HEAD visibility completed before Layer 3 publish ran.
  const firstLayer3Publish = events.indexOf("publish:sw-runtime");
  const layer2Heads = PACKAGE_LAYERS[1].map((name) =>
    events.findIndex((entry) => entry.startsWith(`head:https://registry.npmjs.org/@pwa-platform/${name}/`)),
  );
  for (const idx of layer2Heads) {
    assert.ok(idx !== -1 && idx < firstLayer3Publish, "Layer 2 must be HTTP 200 before Layer 3 publishes");
  }
});

test("publishLayers fails fast on poll timeout and supports dry-run without polling", async () => {
  const tarballs = new Map(ALL_PUBLIC_PACKAGES.map((name) => [name, `/tmp/${name}.tgz`]));
  let headCalls = 0;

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
    fetchPackument: async () => null,
    fetchHead: async () => {
      headCalls += 1;
      return true;
    },
    log: () => {},
  });
  assert.equal(headCalls, 0);
  assert.equal(dryResults.every((r) => r.status === "dry-run"), true);

  await assert.rejects(
    () =>
      publishLayers({
        version: "0.4.4",
        tag: "latest",
        tarballs,
        dryRun: false,
        pollAttempts: 2,
        pollIntervalMs: 0,
        exec: (args) => {
          if (args[0] === "publish") return { status: 0, stdout: "", stderr: "" };
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
        fetchPackument: async () => ({ "dist-tags": { latest: "0.4.3" }, versions: {} }),
        fetchHead: async () => false,
        sleep: async () => {},
        log: () => {},
      }),
    /Timed out waiting for Layer 1 packages/,
  );
});
