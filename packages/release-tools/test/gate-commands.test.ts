import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GATE_COMMANDS } from "../src/gate-commands.js";

describe("GATE_COMMANDS", () => {
  it("lists the ADR-0031 commands, plus the ADR-0053 browser floor check, the ADR-0042 engine smoke and the push network suite, in run order", () => {
    expect(GATE_COMMANDS.map((entry) => entry.command)).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm build",
      "pnpm test",
      "pnpm typecheck",
      "pnpm check:browser-floor",
      "pnpm test:browser",
      "pnpm test:onboarding-smoke",
      "pnpm test:browser:engines",
      "pnpm test:browser:network",
      "pnpm audit --ignore-registry-errors",
    ]);
  });

  it("marks every command blocking except the dependency audit, the engine smoke and the push network suite", () => {
    const nonBlocking = new Set(["pnpm audit --ignore-registry-errors", "pnpm test:browser:engines", "pnpm test:browser:network"]);
    for (const entry of GATE_COMMANDS) {
      expect(entry.blocking).toBe(!nonBlocking.has(entry.command));
    }
  });
});

// S10: a CI `run:` step that GATE_COMMANDS doesn't know about (and vice versa) must be a deliberate, commented
// choice, not a silent gap — otherwise CI could grow a step the local gate never runs, or the reverse, without
// either test noticing.
const CI_RUN_EXCLUSIONS: ReadonlySet<string> = new Set([
  // Diagnostic-only: prints the runner's preinstalled Chrome version, it doesn't run any gate command.
  "google-chrome --version",
  // Diagnostic-only, same as above for the non-blocking Edge job (ADR-0044); that job's test command is
  // `pnpm test:browser`, already a gate command, run with PWA_BROWSER_CHANNEL=msedge.
  "microsoft-edge --version",
  // Documentation publishing is a CI check, but it is outside the PWA package release gate.
  "pnpm docs:build",
  // Documentation and audit-evidence checks run in CI, but do not change the package release gate contract.
  "node --test scripts/check-doc-public-api.test.mjs",
  "pnpm docs:check-public-api",
  "node --test scripts/check-feature-evidence.test.mjs",
  "pnpm docs:check-evidence",
  // Release branch naming is checked in CI, but it does not change the package release gate.
  "pnpm test:release-branch",
  "node --test scripts/portable-a6-cloudflare.test.mjs",
  // Publishability metadata check guards npm OIDC releases and distribution contracts in CI, outside ADR-0031 local gate.
  "pnpm check:publish",
  // Unit tests for CI workspace sharding, OIDC npm publish, packing, shared Cloudflare helpers, and internal-term checks.
  "node --test scripts/run-workspace.test.mjs scripts/publish-npm-packages.test.mjs scripts/pack-npm-packages.test.mjs scripts/lib/cloudflare.test.mjs scripts/check-internal-terms.test.mjs",
  // Packs and restores prebuilt dist outputs across Ubuntu Node 24 jobs to avoid duplicate full builds.
  "tar -cf dist-bundle.tar packages/*/dist",
  "tar -xf dist-bundle.tar && rm -f dist-bundle.tar",
  // Reads the pinned Playwright version to scope the engine-smoke browser cache key.
  "echo \"version=$(node -p \"require('./packages/sw-runtime/node_modules/@playwright/test/package.json').version\")\" >> \"$GITHUB_OUTPUT\"",
  // Ruleset aggregator verifying both parallel Chrome browser shards succeeded without checking out git.
  "node -e 'if (process.env.SHARD_CORE !== \"success\" || process.env.SHARD_FRAMEWORKS !== \"success\") { console.error(\"Chrome shards failed:\", process.env.SHARD_CORE, process.env.SHARD_FRAMEWORKS); process.exit(1); }'",
  // Windows compatibility checks exercise platform-specific paths and process launch, outside the release gate.
  "pnpm --filter @pwa-platform/vite test",
  "pnpm --filter @pwa-platform/entry-resilience test",
  "node --test scripts/spawn-pnpm.test.mjs",
  // The browser floor check itself is the gate command `pnpm check:browser-floor` (Linux CI); on Windows only the parts
  // with platform-specific paths (TypeScript file names, stack frames) are re-run (ADR-0053).
  "node --test scripts/browser-floor-types.test.mjs scripts/test-support/legacy-engine.test.mjs",
  // Installs the engine-smoke browsers with their Linux system libraries; the gate's own command downloads the same
  // browsers without system packages (ADR-0042).
  "pnpm --filter @pwa-platform/sw-runtime exec playwright install --with-deps webkit firefox",
  "pnpm --filter @pwa-platform/sw-runtime exec playwright install-deps webkit firefox",
]);

import { readdirSync } from "node:fs";
import { join } from "node:path";

describe("CI browser shard coverage", () => {
  it("covers every non-deferred workspace package that defines test:browser without overlap", () => {
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const packagesDir = join(repoRoot, "packages");
    const expectedPackages = readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => JSON.parse(readFileSync(join(packagesDir, entry.name, "package.json"), "utf8")) as {
        readonly name: string;
        readonly scripts?: Readonly<Record<string, string>>;
      })
      .filter((pkg) => pkg.name !== "@pwa-platform/nuxt" && typeof pkg.scripts?.["test:browser"] === "string")
      .map((pkg) => pkg.name)
      .sort();

    const ciText = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const filters = [...ciText.matchAll(/^\s*PWA_WORKSPACE_FILTERS:\s*"([^"]+)"\s*$/gm)].map((match) =>
      (match[1] ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    );
    expect(filters.length).toBeGreaterThanOrEqual(4);
    const [coreShard = [], frameworksShard = [], nuxtSuite = [], edgeSuite = []] = filters;

    const overlap = coreShard.filter((pkg) => frameworksShard.includes(pkg));
    expect(overlap).toEqual([]);
    expect([...coreShard, ...frameworksShard].sort()).toEqual(expectedPackages);
    expect(nuxtSuite).toEqual(["@pwa-platform/nuxt"]);
    expect([...edgeSuite].sort()).toEqual(expectedPackages);
  });
});

describe("CI parity", () => {
  function ciRunValues(): readonly string[] {
    const ciPath = fileURLToPath(new URL("../../../.github/workflows/ci.yml", import.meta.url));
    const ciText = readFileSync(ciPath, "utf8");
    return [...ciText.matchAll(/^\s*run:\s*(.+)\s*$/gm)].map((match) => match[1]?.trim() ?? "");
  }

  it("runs every GATE_COMMANDS entry except the install in .github/workflows/ci.yml with identical spelling", () => {
    const runValues = ciRunValues();
    const expected = GATE_COMMANDS.map((entry) => entry.command).filter((command) => command !== "pnpm install --frozen-lockfile");

    for (const command of expected) {
      expect(runValues).toContain(command);
    }
  });

  it("has no ci.yml run: step outside GATE_COMMANDS unless it is an explicit, commented exclusion", () => {
    const runValues = ciRunValues();
    const gateCommands = new Set(GATE_COMMANDS.map((entry) => entry.command));

    for (const value of runValues) {
      if (CI_RUN_EXCLUSIONS.has(value)) continue;
      expect(gateCommands.has(value)).toBe(true);
    }
  });
});
