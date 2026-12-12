import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const PACKAGE_LAYERS = [
  ["contracts"],
  ["core", "engine-workbox", "build-verifier"],
  ["sw-runtime"],
  ["client-runtime"],
  ["vite"],
  ["entry-resilience", "vue", "react"],
];

export const ALL_PUBLIC_PACKAGES = PACKAGE_LAYERS.flat();
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const ALLOWED_TAGS = new Set(["next", "latest"]);

export function parseArgs(argv) {
  const options = {
    dryRun: false,
    pollAttempts: 30,
    pollIntervalMs: 10_000,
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
    } else if (arg === "--poll-attempts") {
      options.pollAttempts = Number(argv[++index]);
    } else if (arg === "--poll-interval-ms") {
      options.pollIntervalMs = Number(argv[++index]);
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

  return options;
}

export function verifyManifestChecksums({ tarballDir, version }) {
  const manifestPath = resolve(tarballDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing release manifest: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.version !== version) {
    throw new Error(`Manifest version ${manifest.version} does not match expected ${version}`);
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
  const result = spawnSync("npm", args, { encoding: "utf8", env: cleanEnv });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function defaultFetchHead(url) {
  try {
    const response = await globalThis.fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function isNotFoundOutput(result) {
  const combined = `${result.stdout}\n${result.stderr}`;
  return /E404|404 Not Found|No match found for version|is not in this registry/i.test(combined);
}

function parseJsonOrNull(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function queryPublishedVersion(exec, npmName, version) {
  const result = exec(["view", `${npmName}@${version}`, "version", "--json"]);
  if (result.status !== 0) {
    if (isNotFoundOutput(result)) return null;
    throw new Error(`npm view ${npmName}@${version} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const parsed = parseJsonOrNull(result.stdout);
  if (parsed === null) return null;
  if (typeof parsed === "string") return parsed === version ? parsed : null;
  if (Array.isArray(parsed)) return parsed.includes(version) ? version : null;
  if (typeof parsed === "object" && parsed.version === version) return version;
  return null;
}

async function checkLayerPackageReady({ exec, fetchHead, npmName, version, tag }) {
  const tarballResult = exec(["view", `${npmName}@${version}`, "dist.tarball", "--json"]);
  if (tarballResult.status !== 0) {
    if (isNotFoundOutput(tarballResult)) return false;
    throw new Error(`npm view ${npmName}@${version} dist.tarball failed: ${tarballResult.stderr || tarballResult.stdout}`);
  }
  const tarballUrl = parseJsonOrNull(tarballResult.stdout);
  if (typeof tarballUrl !== "string" || !tarballUrl.startsWith("https://")) {
    return false;
  }

  const tagsResult = exec(["view", npmName, "dist-tags", "--json"]);
  if (tagsResult.status !== 0) {
    if (isNotFoundOutput(tagsResult)) return false;
    throw new Error(`npm view ${npmName} dist-tags failed: ${tagsResult.stderr || tagsResult.stdout}`);
  }
  const distTags = parseJsonOrNull(tagsResult.stdout);
  if (!distTags || typeof distTags !== "object" || distTags[tag] !== version) {
    return false;
  }

  return await fetchHead(tarballUrl);
}

async function waitForLayerVisibility({
  layerIndex,
  publishedPackages,
  version,
  tag,
  pollAttempts,
  pollIntervalMs,
  exec,
  fetchHead,
  sleep,
  log,
}) {
  let pending = [...publishedPackages];
  for (let attempt = 1; attempt <= pollAttempts; attempt += 1) {
    const nextPending = [];
    for (const name of pending) {
      const npmName = `@pwa-platform/${name}`;
      const ready = await checkLayerPackageReady({ exec, fetchHead, npmName, version, tag });
      if (!ready) nextPending.push(name);
    }
    if (nextPending.length === 0) {
      log(`Layer ${layerIndex + 1} visible on registry (attempt ${attempt}/${pollAttempts}): ${publishedPackages.join(", ")}`);
      return;
    }
    pending = nextPending;
    if (attempt < pollAttempts) {
      log(
        `Waiting for Layer ${layerIndex + 1} registry visibility (${attempt}/${pollAttempts}): ${pending.join(", ")}`,
      );
      await sleep(pollIntervalMs);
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
  pollAttempts = 30,
  pollIntervalMs = 10_000,
  exec = defaultExecNpm,
  fetchHead = defaultFetchHead,
  sleep = delay,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  const results = [];

  for (let layerIndex = 0; layerIndex < PACKAGE_LAYERS.length; layerIndex += 1) {
    const layer = PACKAGE_LAYERS[layerIndex];
    const publishedInLayer = [];
    log(`--- Layer ${layerIndex + 1}/${PACKAGE_LAYERS.length}: ${layer.join(", ")} ---`);

    for (const name of layer) {
      const tarballPath = tarballs.get(name);
      if (!tarballPath) {
        throw new Error(`Missing tarball path for package ${name}`);
      }
      const npmName = `@pwa-platform/${name}`;
      const existing = queryPublishedVersion(exec, npmName, version);
      if (existing === version) {
        log(`[skip] ${npmName}@${version} is already published on npm.`);
        results.push({ layer: layerIndex + 1, package: npmName, status: "skipped" });
        continue;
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
          `Failed publishing ${npmName}@${version} (completed: ${results.map((r) => `${r.package}:${r.status}`).join(", ") || "none"}): ${publishResult.stderr || publishResult.stdout}`,
        );
      }
      results.push({ layer: layerIndex + 1, package: npmName, status: dryRun ? "dry-run" : "published" });
      publishedInLayer.push(name);
    }

    if (!dryRun && publishedInLayer.length > 0) {
      await waitForLayerVisibility({
        layerIndex,
        publishedPackages: publishedInLayer,
        version,
        tag,
        pollAttempts,
        pollIntervalMs,
        exec,
        fetchHead,
        sleep,
        log,
      });
    }
  }

  return results;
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
  });
  const results = await publishLayers({
    version: options.version,
    tag: options.tag,
    tarballs,
    dryRun: options.dryRun,
    pollAttempts: options.pollAttempts,
    pollIntervalMs: options.pollIntervalMs,
  });
  writeSummary(results, options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
