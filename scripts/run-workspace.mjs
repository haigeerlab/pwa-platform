import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPnpm } from "./spawn-pnpm.mjs";

const OPERATIONS = new Set(["build", "test", "test:browser", "test:browser:engines", "test:browser:network", "test:browser:real", "test:browser:android", "test:browser:ios", "typecheck"]);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function readWorkspacePackageNames(repoRoot = ROOT) {
  const packagesDir = join(repoRoot, "packages");
  const names = new Set();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(packagesDir, entry.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.name === "string" && manifest.name.length > 0) {
      names.add(manifest.name);
    }
  }
  return names;
}

function parseWorkspaceArgs(args) {
  const normalized = args[0] === "--" ? args.slice(1) : args;
  let target;
  let noBuild = false;
  for (let index = 0; index < normalized.length; index += 1) {
    const arg = normalized[index];
    if (arg === "--no-build") {
      noBuild = true;
    } else if (arg.startsWith("--filter=")) {
      if (target !== undefined) throw new Error(`Duplicate --filter argument: ${arg}`);
      target = arg.slice("--filter=".length);
      if (!target) throw new Error("Empty --filter argument");
    } else if (arg === "--filter") {
      if (target !== undefined) throw new Error(`Duplicate --filter argument: ${arg}`);
      target = normalized[++index];
      if (!target || target.startsWith("--")) throw new Error("Missing value after --filter");
    } else {
      throw new Error(`Unsupported arguments: ${args.join(" ")} (expected --filter <package> and/or --no-build)`);
    }
  }
  return { target, noBuild };
}

function parseWorkspaceFilters(rawFilters, workspacePackageNames) {
  if (rawFilters === undefined) return undefined;
  const parts = rawFilters.split(",").map((item) => item.trim());
  if (parts.length === 0 || parts.some((item) => item.length === 0)) {
    throw new Error(`Invalid PWA_WORKSPACE_FILTERS value: ${JSON.stringify(rawFilters)}`);
  }
  if (workspacePackageNames) {
    for (const pkg of parts) {
      if (!workspacePackageNames.has(pkg)) {
        throw new Error(`Unknown workspace package in PWA_WORKSPACE_FILTERS: ${pkg}`);
      }
    }
  }
  return parts;
}

export function planWorkspaceCommands({ operation, args = [], env = {}, workspacePackageNames } = {}) {
  if (!OPERATIONS.has(operation)) {
    throw new Error(`Unsupported workspace operation: ${operation ?? "(missing)"}`);
  }
  const { target, noBuild } = parseWorkspaceArgs(args);
  const filters = parseWorkspaceFilters(env.PWA_WORKSPACE_FILTERS, workspacePackageNames);
  if (target && filters) {
    throw new Error("Cannot combine --filter with PWA_WORKSPACE_FILTERS");
  }

  const skipImplicitBuild = noBuild || env.PWA_SKIP_IMPLICIT_BUILD === "1";
  // Browser suites run one package at a time. pnpm's default concurrency (4) starts several real Chromes at
  // once, and under that load the Push click scenario timed out 4 times in 20 (spec/browser-test-harness.md,
  // "增补：全仓浏览器测试逐包串行"); a gate result must not depend on how busy the machine is.
  const concurrency = operation.startsWith("test:browser") ? ["--workspace-concurrency=1"] : [];
  const commands = [];

  if (filters) {
    if (!skipImplicitBuild && operation !== "build") {
      commands.push(["--recursive", "run", "build"]);
    }
    if (operation === "test:browser:engines" && env.PWA_SKIP_PLAYWRIGHT_INSTALL !== "1") {
      commands.push(["--filter", "@pwa-platform/sw-runtime", "exec", "playwright", "install", "webkit", "firefox"]);
    }
    const filterArgs = filters.flatMap((name) => ["--filter", name]);
    commands.push([...filterArgs, "--no-bail", ...concurrency, "run", operation]);
    return commands;
  }

  // Workspace packages consume their dependencies through the built `dist`, so build those first unless skipped.
  if (target) {
    if (!skipImplicitBuild && operation !== "build") {
      // A package without workspace dependencies matches nothing here, which is fine.
      commands.push(["--filter", `${target}^...`, "run", "build"]);
    }
    if (operation === "test:browser:engines" && env.PWA_SKIP_PLAYWRIGHT_INSTALL !== "1") {
      commands.push(["--filter", "@pwa-platform/sw-runtime", "exec", "playwright", "install", "webkit", "firefox"]);
    }
    // A misspelled package name must fail instead of silently running nothing.
    commands.push(["--filter", target, "--fail-if-no-match", "run", operation]);
    return commands;
  }

  if (!skipImplicitBuild && operation !== "build") {
    commands.push(["--recursive", "run", "build"]);
  }
  if (operation === "test:browser:engines" && env.PWA_SKIP_PLAYWRIGHT_INSTALL !== "1") {
    commands.push(["--filter", "@pwa-platform/sw-runtime", "exec", "playwright", "install", "webkit", "firefox"]);
  }
  // Every non-build operation runs to the end and fails once at the end: one flaky package must not hide the other
  // packages' results (spec/browser-test-harness.md, "增补：全仓非构建操作不在首个失败处中止"). The exit code still
  // reports any failure. `build` stops at the first failure, since later packages need earlier dists.
  const bailFlags = operation === "build" ? [] : ["--no-bail"];
  commands.push(["--recursive", ...bailFlags, ...concurrency, "run", operation]);
  return commands;
}

function run(args) {
  const result = spawnPnpm(args, { stdio: "inherit" });
  if (result.error) process.stderr.write(`Failed to run pnpm ${args.join(" ")}: ${result.error.message}\n`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  const [operation, ...args] = process.argv.slice(2);
  const workspacePackageNames = process.env.PWA_WORKSPACE_FILTERS !== undefined ? readWorkspacePackageNames() : undefined;
  const commands = planWorkspaceCommands({ operation, args, env: process.env, workspacePackageNames });
  for (const commandArgs of commands) run(commandArgs);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
