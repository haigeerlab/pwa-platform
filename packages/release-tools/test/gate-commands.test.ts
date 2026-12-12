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
  // Unit tests for CI workspace sharding and OIDC npm publish helper scripts.
  "node --test scripts/run-workspace.test.mjs scripts/publish-npm-packages.test.mjs",
  // Ruleset aggregator verifying both parallel Chrome browser shards succeeded.
  "node scripts/check-ci-needs.mjs",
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
]);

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
