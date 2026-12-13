#!/usr/bin/env node
// Scan tracked files, untracked non-ignored files, and optionally full git history
// for internal/business terms that must never enter this public repository.
// The term list itself MUST live outside the repository.
//
// Usage: node scripts/check-internal-terms.mjs [--history] [--strict] [--terms <path>]
// Term list resolution order:
//   1. --terms <path>
//   2. $PWA_PLATFORM_INTERNAL_TERMS
//   3. ~/.config/pwa-platform/internal-terms.txt (if present)
//   4. ~/.config/haigeerlab/internal-terms.txt (if present)
//   5. ~/.config/pwa-platform/internal-terms.txt (fallback path)
// Format: one case-insensitive regular expression per line (`#` starts a comment);
//   prefix a line with `cs:` to make that expression case-sensitive.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv) {
  let strict = false;
  let includeHistory = false;
  let termsArg;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--" && index === 0) {
      continue;
    }
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--history") {
      includeHistory = true;
    } else if (arg.startsWith("--terms=")) {
      termsArg = arg.slice("--terms=".length);
      if (!termsArg) {
        throw new Error("Empty value for --terms");
      }
    } else if (arg === "--terms") {
      termsArg = argv[index + 1];
      if (!termsArg || termsArg.startsWith("-")) {
        throw new Error("Missing value after --terms");
      }
      index += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { strict, includeHistory, termsArg };
}

export function resolveTermListPath({ termsArg, env = process.env, home = homedir(), exists = existsSync } = {}) {
  if (termsArg) return termsArg;
  if (env.PWA_PLATFORM_INTERNAL_TERMS) return env.PWA_PLATFORM_INTERNAL_TERMS;

  const repoSpecific = join(home, ".config", "pwa-platform", "internal-terms.txt");
  if (exists(repoSpecific)) return repoSpecific;

  const sharedOrg = join(home, ".config", "haigeerlab", "internal-terms.txt");
  if (exists(sharedOrg)) return sharedOrg;

  return repoSpecific;
}

export function parseTermList(raw) {
  const lines = raw.split(/\r?\n/);
  const patterns = [];

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const isCaseSensitive = trimmed.startsWith("cs:");
    const source = isCaseSensitive ? trimmed.slice(3) : trimmed;
    if (!source) {
      throw new Error(`Empty regular expression at term list line ${index + 1}`);
    }

    try {
      patterns.push(isCaseSensitive ? new RegExp(source) : new RegExp(source, "i"));
    } catch {
      // Never echo the raw pattern text in logs so sensitive rules stay private.
      throw new Error(`Invalid regular expression at term list line ${index + 1}`);
    }
  }

  return patterns;
}

// Never log matched line contents or potentially sensitive paths verbatim.
export function scanText(label, text, patterns, hits = []) {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const patternIndex = patterns.findIndex((re) => re.test(line));
    if (patternIndex >= 0) {
      hits.push(`${label}:${index + 1} (pattern #${patternIndex + 1})`);
    }
  }
  return hits;
}

export function scanRepository({ repoRoot = REPO_ROOT, patterns, includeHistory = false }) {
  const git = (...args) =>
    execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });

  const hits = [];
  const files = git("ls-files", "-z", "-co", "--exclude-standard").split("\0").filter(Boolean);

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const fullPath = join(repoRoot, file);
    if (!existsSync(fullPath)) continue;
    if (!statSync(fullPath).isFile()) continue;

    const pathPatternIndex = patterns.findIndex((re) => re.test(file));
    const label = pathPatternIndex >= 0 ? `file#${index + 1}` : file;
    if (pathPatternIndex >= 0) {
      hits.push(`${label}:0 (path pattern #${pathPatternIndex + 1})`);
    }

    const bytes = readFileSync(fullPath);
    if (!bytes.includes(0)) {
      scanText(label, bytes.toString("utf8"), patterns, hits);
    }
  }

  if (includeHistory) {
    let hasCommits = false;
    try {
      git("rev-parse", "--verify", "HEAD");
      hasCommits = true;
    } catch {
      // Empty repository with no commits yet.
    }
    if (hasCommits) {
      const log = git("log", "--all", "-p", "--format=commit %H%n%B");
      scanText("history", log, patterns, hits);
    }
  }

  return hits;
}

export function main(argv = process.argv.slice(2)) {
  const { strict, includeHistory, termsArg } = parseArgs(argv);
  const listPath = resolveTermListPath({ termsArg });

  if (!existsSync(listPath)) {
    const msg = `[check-internal-terms] term list not found at ${listPath}; ${strict ? "failing (--strict)." : "skipped."}`;
    if (strict) {
      console.error(msg);
      process.exit(1);
    }
    console.warn(msg);
    return;
  }

  let rawList;
  try {
    rawList = readFileSync(listPath, "utf8");
  } catch (error) {
    console.error(`[check-internal-terms] unable to read term list: ${error?.code || error?.message || "unknown error"}`);
    process.exit(1);
  }

  const patterns = parseTermList(rawList);
  if (patterns.length === 0) {
    console.error("[check-internal-terms] term list contains no active patterns.");
    process.exit(1);
  }

  const hits = scanRepository({ repoRoot: REPO_ROOT, patterns, includeHistory });
  if (hits.length > 0) {
    console.error(`[check-internal-terms] ${hits.length} hit(s):`);
    for (const hit of hits) {
      console.error(`  ${hit}`);
    }
    process.exit(1);
  }

  console.log(`[check-internal-terms] clean (${patterns.length} patterns${includeHistory ? ", history included" : ""}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
