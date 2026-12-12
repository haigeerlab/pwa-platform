export const REPOSITORY_URL = "https://github.com/haigeerlab/pwa-platform.git";

export const PACKAGE_LAYERS = [
  ["contracts"],
  ["core", "engine-workbox", "build-verifier"],
  ["sw-runtime"],
  ["client-runtime"],
  ["vite"],
  ["entry-resilience", "vue", "react"],
];

export const ALL_PUBLIC_PACKAGES = PACKAGE_LAYERS.flat();
export const PUBLIC_PACKAGES = ALL_PUBLIC_PACKAGES;

export const PRIVATE_PACKAGES = [
  "browser-test-harness",
  "examples-browser-e2e",
  "nuxt",
  "push",
  "offline-write",
  "release-tools",
];
