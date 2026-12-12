import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ALL_PUBLIC_PACKAGES, PACKAGE_LAYERS } from "./public-packages.mjs";

export { ALL_PUBLIC_PACKAGES, PACKAGE_LAYERS };
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const ALLOWED_TAGS = new Set(["next", "latest"]);
const DEFAULT_NPM_TIMEOUT_MS = 120_000;
const DEFAULT_DEADLINE_MS = 24 * 60 * 1000;

export function parseArgs(argv) {
  const options = {
    dryRun: false,
    pollAttempts: 36,
    pollIntervalMs: 10_000,
    deadlineMs: DEFAULT_DEADLINE_MS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--version") {
      options.version = argv[++index];
    } else if (arg === "--tag") {
      options.tag = argv[++index];
    } else if (arg === "--tarball-dir") {
      options.tarballDir = argv[++index];
    } else if (arg === "--expected-commit-sha") {
      options.expectedCommitSha = argv[++index];
    } else if (arg === "--poll-attempts") {
      options.pollAttempts = Number(argv[++index]);
    } else if (arg === "--poll-interval-ms") {
      options.pollIntervalMs = Number(argv[++index]);
    } else if (arg === "--deadline-ms") {
      options.deadlineMs = Number(argv[++index]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!SEMVER_PATTERN.test(options.version ?? "")) {
    throw new Error(`Invalid or missing --version: ${options.version ?? "(missing)"}`);
  }
  if (!ALLOWED_TAGS.has(options.tag ?? "")) {
    throw new Error(`Invalid or missing --tag (expected next or latest): ${options.tag ?? "(missing)"}`);
  }
  if (options.version.includes("-") && options.tag === "latest") {
    throw new Error(`Prerelease version ${options.version} cannot be published with --tag latest`);
  }
  if (!options.tarballDir) {
    throw new Error("Missing --tarball-dir");
  }
  if (!Number.isInteger(options.pollAttempts) || options.pollAttempts < 1) {
    throw new Error(`Invalid --poll-attempts: ${options.pollAttempts}`);
  }
  if (!Number.isInteger(options.pollIntervalMs) || options.pollIntervalMs < 0) {
    throw new Error(`Invalid --poll-interval-ms: ${options.pollIntervalMs}`);
  }
  if (!Number.isInteger(options.deadlineMs) || options.deadlineMs < 1) {
    throw new Error(`Invalid --deadline-ms: ${options.deadlineMs}`);
  }

  return options;
}

function defaultInspectTarball(filePath) {
  const raw = execFileSync("tar", ["-xOzf", filePath, "package/package.json"], { encoding: "utf8" });
  return JSON.parse(raw);
}

export function verifyManifestChecksums({
  tarballDir,
  version,
  expectedCommitSha,
  inspectTarball = defaultInspectTarball,
}) {
  const manifestPath = resolve(tarballDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing release manifest: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.version !== version) {
    throw new Error(`Manifest version ${manifest.version} does not match expected ${version}`);
  }
  if (expectedCommitSha && manifest.commitSha !== expectedCommitSha) {
    throw new Error(`Manifest commitSha ${manifest.commitSha} does not match expected ${expectedCommitSha}`);
  }
  if (!Array.isArray(manifest.packages)) {
    throw new Error("Manifest packages must be an array");
  }

  const byName = new Map();
  for (const entry of manifest.packages) {
    if (
      !entry?.name ||
      !entry?.filename ||
      basename(entry.filename) !== entry.filename ||
      !/^[a-f0-9]{64}$/.test(entry.sha256 ?? "")
    ) {
      throw new Error(`Malformed manifest package entry: ${JSON.stringify(entry)}`);
    }
    if (entry.npmName && entry.npmName !== `@pwa-platform/${entry.name}`) {
      throw new Error(`Manifest npmName mismatch for ${entry.name}: ${entry.npmName}`);
    }
    if (byName.has(entry.name)) {
      throw new Error(`Duplicate manifest package entry: ${entry.name}`);
    }
    byName.set(entry.name, entry);
  }

  const tarballs = new Map();
  for (const name of ALL_PUBLIC_PACKAGES) {
    const entry = byName.get(name);
    if (!entry) {
      throw new Error(`Manifest is missing public package: ${name}`);
    }
    const filePath = resolve(tarballDir, entry.filename);
    if (!existsSync(filePath)) {
      throw new Error(`Missing tarball file: ${filePath}`);
    }
    const actualSha = createHash("sha256").update(readFileSync(filePath)).digest("hex");
    if (actualSha !== entry.sha256) {
      throw new Error(`SHA-256 mismatch for ${entry.filename}: expected ${entry.sha256}, got ${actualSha}`);
    }
    const pkgMeta = inspectTarball(filePath);
    const expectedNpmName = `@pwa-platform/${name}`;
    if (pkgMeta?.name !== expectedNpmName || pkgMeta?.version !== version) {
      throw new Error(
        `Tarball ${entry.filename} contains ${pkgMeta?.name}@${pkgMeta?.version}, expected ${expectedNpmName}@${version}`,
      );
    }
    tarballs.set(name, filePath);
  }
  if (byName.size !== ALL_PUBLIC_PACKAGES.length) {
    throw new Error(`Expected ${ALL_PUBLIC_PACKAGES.length} packages in manifest, got ${byName.size}`);
  }
  return tarballs;
}

function defaultExecNpm(args) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_AUTH_TOKEN;
  delete cleanEnv.NPM_TOKEN;
  const result = spawnSync("npm", args, { encoding: "utf8", env: cleanEnv, timeout: DEFAULT_NPM_TIMEOUT_MS });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function buildPackumentUrl(npmName, now = Date.now()) {
  return `https://registry.npmjs.org/${npmName}?_=${now}`;
}

async function defaultFetchPackument(npmName) {
  const response = await globalThis.fetch(buildPackumentUrl(npmName), {
    headers: {
      accept: "application/json",
      "cache-control": "no-cache",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`GET ${npmName} packument failed (${response.status})`);
  }
  return await response.json();
}

async function defaultFetchHead(url) {
  try {
    const response = await globalThis.fetch(url, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function queryPublishedVersion(fetchPackument, npmName, version) {
  const packument = await fetchPackument(npmName);
  if (!packument || typeof packument !== "object") {
    return null;
  }
  const hasVersion = Boolean(
    packument.versions && typeof packument.versions === "object" && packument.versions[version],
  );
  return hasVersion ? version : null;
}

async function checkLayerPackageReady({ fetchPackument, fetchHead, npmName, version, tag }) {
  let packument;
  try {
    packument = await fetchPackument(npmName);
  } catch {
    return false;
  }
  if (!packument || typeof packument !== "object") {
    return false;
  }

  const distTags = packument["dist-tags"];
  if (!distTags || typeof distTags !== "object" || distTags[tag] !== version) {
    return false;
  }

  const tarballUrl = packument.versions?.[version]?.dist?.tarball;
  if (typeof tarballUrl !== "string" || !tarballUrl.startsWith("https://")) {
    return false;
  }

  return await fetchHead(tarballUrl);
}

async function waitForLayerVisibility({
  layerIndex,
  packagesToVerify,
  version,
  tag,
  pollAttempts,
  pollIntervalMs,
  deadlineAt,
  now,
  fetchPackument,
  fetchHead,
  sleep,
  log,
}) {
  let pending = [...packagesToVerify];
  for (let attempt = 1; attempt <= pollAttempts; attempt += 1) {
    const checks = await Promise.all(
      pending.map(async (name) => ({
        name,
        ready: await checkLayerPackageReady({
          fetchPackument,
          fetchHead,
          npmName: `@pwa-platform/${name}`,
          version,
          tag,
        }),
      })),
    );
    const nextPending = checks.filter((entry) => !entry.ready).map((entry) => entry.name);
    if (nextPending.length === 0) {
      log(`Layer ${layerIndex + 1} visible on registry (attempt ${attempt}/${pollAttempts}): ${packagesToVerify.join(", ")}`);
      return;
    }
    pending = nextPending;
    if (attempt < pollAttempts) {
      const remainingMs = deadlineAt - now();
      if (remainingMs <= 0) break;
      const waitMs = Math.min(pollIntervalMs, remainingMs);
      log(
        `Waiting for Layer ${layerIndex + 1} registry visibility (${attempt}/${pollAttempts}): ${pending.join(", ")}`,
      );
      await sleep(waitMs);
    }
  }
  throw new Error(
    `Timed out waiting for Layer ${layerIndex + 1} packages to become visible on npm with tag "${tag}": ${pending.join(", ")}`,
  );
}

export async function publishLayers({
  version,
  tag,
  tarballs,
  dryRun = false,
  pollAttempts = 36,
  pollIntervalMs = 10_000,
  deadlineMs = DEFAULT_DEADLINE_MS,
  now = Date.now,
  exec = defaultExecNpm,
  fetchPackument = defaultFetchPackument,
  fetchHead = defaultFetchHead,
  sleep = delay,
  log = (line) => process.stdout.write(`${line}\n`),
  resultsOut = [],
}) {
  const deadlineAt = now() + deadlineMs;

  for (let layerIndex = 0; layerIndex < PACKAGE_LAYERS.length; layerIndex += 1) {
    const layer = PACKAGE_LAYERS[layerIndex];
    const verifyInLayer = [];
    log(`--- Layer ${layerIndex + 1}/${PACKAGE_LAYERS.length}: ${layer.join(", ")} ---`);

    for (const name of layer) {
      const tarballPath = tarballs.get(name);
      if (!tarballPath) {
        throw new Error(`Missing tarball path for package ${name}`);
      }
      const npmName = `@pwa-platform/${name}`;
      if (!dryRun) {
        if (now() >= deadlineAt) {
          throw new Error(`Publish deadline exceeded before publishing ${npmName}@${version}`);
        }
        const existing = await queryPublishedVersion(fetchPackument, npmName, version);
        if (existing === version) {
          log(`[skip] ${npmName}@${version} is already published on npm; verifying layer visibility.`);
          resultsOut.push({ layer: layerIndex + 1, package: npmName, status: "skipped" });
          verifyInLayer.push(name);
          continue;
        }
      }

      const publishArgs = ["publish", tarballPath, "--access", "public", "--tag", tag];
      if (dryRun) {
        publishArgs.push("--dry-run");
      } else {
        publishArgs.push("--provenance");
      }

      log(`[${dryRun ? "dry-run" : "publish"}] ${npmName}@${version} (--tag ${tag})`);
      const publishResult = exec(publishArgs);
      if (publishResult.status !== 0) {
        throw new Error(
          `Failed publishing ${npmName}@${version} (completed: ${resultsOut.map((r) => `${r.package}:${r.status}`).join(", ") || "none"}): ${publishResult.stderr || publishResult.stdout}`,
        );
      }
      resultsOut.push({ layer: layerIndex + 1, package: npmName, status: dryRun ? "dry-run" : "published" });
      verifyInLayer.push(name);
    }

    if (!dryRun && verifyInLayer.length > 0) {
      await waitForLayerVisibility({
        layerIndex,
        packagesToVerify: verifyInLayer,
        version,
        tag,
        pollAttempts,
        pollIntervalMs,
        deadlineAt,
        now,
        fetchPackument,
        fetchHead,
        sleep,
        log,
      });
    }
  }

  return resultsOut;
}

function writeSummary(results, { version, tag, dryRun }) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const rows = results.map((item) => `| ${item.layer} | \`${item.package}\` | ${item.status} |`);
  const content = [
    `## npm OIDC Release Summary (\`${version}\`, tag \`${tag}\`${dryRun ? ", dry-run" : ""})`,
    "",
    "| Layer | Package | Status |",
    "| --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  appendFileSync(summaryPath, content, "utf8");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const tarballs = verifyManifestChecksums({
    tarballDir: options.tarballDir,
    version: options.version,
    expectedCommitSha: options.expectedCommitSha,
  });
  const results = [];
  try {
    await publishLayers({
      version: options.version,
      tag: options.tag,
      tarballs,
      dryRun: options.dryRun,
      pollAttempts: options.pollAttempts,
      pollIntervalMs: options.pollIntervalMs,
      deadlineMs: options.deadlineMs,
      resultsOut: results,
    });
  } finally {
    if (results.length > 0) writeSummary(results, options);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
