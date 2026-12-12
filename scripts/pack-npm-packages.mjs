import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLIC_PACKAGES } from "./public-packages.mjs";
import { spawnPnpm } from "./spawn-pnpm.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;

export function parsePackArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--version") {
      options.version = argv[++index];
    } else if (arg === "--commit-sha") {
      options.commitSha = argv[++index];
    } else if (arg === "--out-dir") {
      options.outDir = argv[++index];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!SEMVER_PATTERN.test(options.version ?? "")) {
    throw new Error(`Invalid or missing --version: ${options.version ?? "(missing)"}`);
  }
  if (!options.outDir) {
    throw new Error("Missing --out-dir");
  }
  return options;
}

export function verifyWorkspaceVersions(version, repoRoot = ROOT) {
  for (const name of PUBLIC_PACKAGES) {
    const pkgPath = join(repoRoot, "packages", name, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (pkg.version !== version) {
      throw new Error(`Workspace ${pkg.name ?? name} version is ${pkg.version}, expected ${version}`);
    }
  }
}

export function packPublicPackages({
  version,
  commitSha = "",
  outDir,
  repoRoot = ROOT,
  runPack = (name, destDir) => {
    const result = spawnPnpm(["--filter", `@pwa-platform/${name}`, "pack", "--pack-destination", destDir], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`pnpm pack failed for @pwa-platform/${name} (exit ${result.status ?? 1})`);
    }
  },
}) {
  verifyWorkspaceVersions(version, repoRoot);
  const resolvedOutDir = resolve(repoRoot, outDir);
  rmSync(resolvedOutDir, { recursive: true, force: true });
  mkdirSync(resolvedOutDir, { recursive: true });

  const packages = PUBLIC_PACKAGES.map((name) => {
    runPack(name, resolvedOutDir);
    const filename = `pwa-platform-${name}-${version}.tgz`;
    const fullPath = join(resolvedOutDir, filename);
    if (!existsSync(fullPath)) {
      throw new Error(`Expected packed tarball not found: ${fullPath}`);
    }
    const sha256 = createHash("sha256").update(readFileSync(fullPath)).digest("hex");
    return { name, npmName: `@pwa-platform/${name}`, filename, sha256 };
  });

  const manifest = { version, commitSha, packages };
  writeFileSync(join(resolvedOutDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

function main() {
  const options = parsePackArgs(process.argv.slice(2));
  const manifest = packPublicPackages(options);
  process.stdout.write(`Packed ${manifest.packages.length} public packages for ${manifest.version}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
