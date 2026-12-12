import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLOUDFLARE_PROJECTS, isAllowedSiteFile, listFiles, readKeychain, sha256 } from "./cloudflare.mjs";

test("CLOUDFLARE_PROJECTS exposes react and vue demo projects", () => {
  assert.deepEqual(CLOUDFLARE_PROJECTS, {
    react: "pwa-platform-react-demo",
    vue: "pwa-platform-vue-demo",
  });
});

test("isAllowedSiteFile allows core artifacts, icons, screenshots, and fingerprinted assets only", () => {
  assert.equal(isAllowedSiteFile("_headers"), true);
  assert.equal(isAllowedSiteFile("app/sw.js"), true);
  assert.equal(isAllowedSiteFile("app/pwa-entry.html"), true);
  assert.equal(isAllowedSiteFile("app/icons/192-maskable.png"), true);
  assert.equal(isAllowedSiteFile("app/screenshots/wide.png"), true);
  assert.equal(isAllowedSiteFile("app/assets/index-AbCd1234.js"), true);
  assert.equal(isAllowedSiteFile("app/assets/unhashed.js"), false);
  assert.equal(isAllowedSiteFile("app/secret.json"), false);
});

test("listFiles returns normalized relative paths and sha256 hashes deterministically", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwa-cf-lib-"));
  try {
    mkdirSync(join(dir, "app/assets"), { recursive: true });
    writeFileSync(join(dir, "_headers"), "ok\n");
    writeFileSync(join(dir, "app/assets/main-12345678.js"), "export {};\n");
    assert.deepEqual(listFiles(dir).sort(), ["_headers", "app/assets/main-12345678.js"]);
    assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readKeychain safely returns undefined for missing service without throwing", () => {
  assert.equal(readKeychain("pwa-platform-nonexistent-test-service"), undefined);
});
