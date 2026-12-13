import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { relative, resolve } from "node:path";

export const CLOUDFLARE_PROJECTS = {
  react: "pwa-platform-react-demo",
  vue: "pwa-platform-vue-demo",
};

export const FINGERPRINTED_ASSET_RE =
  /^app\/assets\/[a-zA-Z0-9_-]+-[a-zA-Z0-9_-]{8,}\.(?:js|css|png|svg|webp)$/;

export function isAllowedSiteFile(path) {
  return (
    [
      "_headers",
      "app/index.html",
      "app/offline.html",
      "app/sw.js",
      "app/pwa-recovery-worker.js",
      "app/manifest.webmanifest",
      "app/pwa-entry.html",
      "app/entry-manifest.json",
    ].includes(path) ||
    /^app\/icons\/(?:192|512)(?:-maskable)?\.png$/.test(path) ||
    /^app\/screenshots\/(?:wide|narrow)\.png$/.test(path) ||
    FINGERPRINTED_ASSET_RE.test(path)
  );
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function listFiles(directory, symlinkMessage = "Directory must not contain symlinks") {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isSymbolicLink()) throw new Error(symlinkMessage);
    if (entry.isFile()) files.push(relative(directory, resolve(entry.parentPath, entry.name)).replaceAll("\\", "/"));
  }
  return files;
}

export function readKeychain(service) {
  if (process.platform !== "darwin") return undefined;
  try {
    return execFileSync("/usr/bin/security", ["find-generic-password", "-a", process.env.USER ?? "", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

export function fetchWithTimeout(url, init = {}, timeoutMs = 30_000) {
  const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  return globalThis.fetch(url, { ...init, signal });
}

export function r2Curl(command, curlConfig, timeoutSeconds = 60) {
  const args = ["-q", "-K", "-", "--silent", "--show-error", "--max-time", String(timeoutSeconds), ...command];
  const result = spawnSync("curl", args, {
    input: curlConfig,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0 || !/^\d{3}$/.test(result.stdout.trim())) {
    throw new Error("R2 S3 request failed before a valid HTTP response");
  }
  return Number(result.stdout.trim());
}
