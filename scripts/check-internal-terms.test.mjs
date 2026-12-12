import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseArgs,
  parseTermList,
  resolveTermListPath,
  scanRepository,
  scanText,
} from "./check-internal-terms.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./check-internal-terms.mjs", import.meta.url));

function withTempRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pwa-terms-check-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  git("init", "--quiet");
  try {
    return fn(dir, git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("parseArgs parses flags and handles pnpm leading separator", () => {
  assert.deepEqual(parseArgs(["--", "--strict", "--history", "--terms", "/tmp/t.txt"]), {
    strict: true,
    includeHistory: true,
    termsArg: "/tmp/t.txt",
  });
  assert.deepEqual(parseArgs(["--terms=/tmp/other.txt"]), {
    strict: false,
    includeHistory: false,
    termsArg: "/tmp/other.txt",
  });
  assert.throws(() => parseArgs(["--terms"]), /Missing value/);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown option/);
});

test("resolveTermListPath follows priority order", () => {
  const home = "/home/tester";
  const repoSpecific = join(home, ".config", "pwa-platform", "internal-terms.txt");
  const sharedOrg = join(home, ".config", "haigeerlab", "internal-terms.txt");

  assert.equal(resolveTermListPath({ termsArg: "/custom/terms.txt", home, exists: () => true }), "/custom/terms.txt");
  assert.equal(
    resolveTermListPath({ env: { PWA_PLATFORM_INTERNAL_TERMS: "/env/terms.txt" }, home, exists: () => true }),
    "/env/terms.txt",
  );
  assert.equal(resolveTermListPath({ env: {}, home, exists: (p) => p === repoSpecific || p === sharedOrg }), repoSpecific);
  assert.equal(resolveTermListPath({ env: {}, home, exists: (p) => p === sharedOrg }), sharedOrg);
  assert.equal(resolveTermListPath({ env: {}, home, exists: () => false }), repoSpecific);
});

test("parseTermList parses comments, case sensitivity, and redacts invalid regex", () => {
  const patterns = parseTermList("# comment\n\nsecret_field\ncs:ExactToken\n");
  assert.equal(patterns.length, 2);
  assert.equal(patterns[0].test("SECRET_FIELD"), true);
  assert.equal(patterns[1].test("exacttoken"), false);
  assert.equal(patterns[1].test("ExactToken"), true);

  assert.throws(
    () => parseTermList("# ok\nSECRET_[UNCLOSED\n"),
    (err) => err instanceof Error && /line 2/.test(err.message) && !err.message.includes("SECRET_"),
  );
});

test("scanRepository detects tracked content leaks, untracked path leaks, binary safety, and history", () => {
  withTempRepo((dir, git) => {
    const patterns = parseTermList("forbidden_biz\ncs:PrivateDump\n");

    writeFileSync(join(dir, "clean.txt"), "hello world\n", "utf8");
    writeFileSync(join(dir, "binary.bin"), Uint8Array.from([0x00, 0x01, 0x02]));
    git("add", "clean.txt", "binary.bin");
    git("commit", "-m", "initial clean commit", "--quiet");
    assert.deepEqual(scanRepository({ repoRoot: dir, patterns }), []);

    // Untracked file with sensitive filename (redacted in output)
    writeFileSync(join(dir, "PrivateDump_export.json"), '{"ok":true}\n', "utf8");
    const pathHits = scanRepository({ repoRoot: dir, patterns });
    assert.equal(pathHits.length, 1);
    assert.match(pathHits[0], /^file#\d+:0 \(path pattern #2\)$/);
    assert.equal(pathHits[0].includes("PrivateDump"), false);

    // Untracked file with sensitive body content (redacted in output)
    rmSync(join(dir, "PrivateDump_export.json"));
    writeFileSync(join(dir, "notes.txt"), "row1\ncontains FORBIDDEN_BIZ payload\n", "utf8");
    const contentHits = scanRepository({ repoRoot: dir, patterns });
    assert.deepEqual(contentHits, ["notes.txt:2 (pattern #1)"]);

    // Committed then deleted: only caught with includeHistory=true
    git("add", "notes.txt");
    git("commit", "-m", "leak temporarily", "--quiet");
    git("rm", "-q", "notes.txt");
    git("commit", "-m", "remove leak", "--quiet");

    assert.deepEqual(scanRepository({ repoRoot: dir, patterns, includeHistory: false }), []);
    const historyHits = scanRepository({ repoRoot: dir, patterns, includeHistory: true });
    assert.equal(historyHits.some((hit) => hit.startsWith("history:") && hit.includes("(pattern #1)")), true);
  });
});

test("scanText never leaks matched content", () => {
  const hits = scanText("sample.txt", "safe\nvery_secret_value\n", parseTermList("very_secret_value"), []);
  assert.deepEqual(hits, ["sample.txt:2 (pattern #1)"]);
});

test("CLI skips when term list is missing unless --strict is set", () => {
  const missing = join(tmpdir(), `missing-terms-${Date.now()}.txt`);
  const soft = spawnSync(process.execPath, [SCRIPT_PATH, "--terms", missing], { encoding: "utf8" });
  assert.equal(soft.status, 0);
  assert.match(soft.stderr, /skipped\./);

  const strict = spawnSync(process.execPath, [SCRIPT_PATH, "--terms", missing, "--strict"], { encoding: "utf8" });
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /failing \(--strict\)/);
});
