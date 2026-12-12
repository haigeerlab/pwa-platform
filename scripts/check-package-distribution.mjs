import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ordered = ['contracts', 'core', 'engine-workbox', 'build-verifier', 'sw-runtime', 'client-runtime', 'vite', 'entry-resilience', 'vue', 'react'];
const expected = new Set(ordered.map((name) => `@pwa-platform/${name}`));
const version = JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'package.json'), 'utf8')).version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version)) {
  throw new Error(`Invalid public package version: ${version}`);
}
const license = readFileSync(join(root, 'packages', 'contracts', 'LICENSE'), 'utf8');
const published = new Set();
for (const name of ordered) {
  const directory = join(root, 'packages', name);
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (pkg.name !== `@pwa-platform/${name}` || pkg.version !== version || pkg.private === true || pkg.license !== 'MIT') {
    throw new Error(`Invalid publish metadata: ${name}`);
  }
  if (pkg.publishConfig?.registry !== 'https://registry.npmjs.org/' || pkg.publishConfig?.access !== 'public' || pkg.publishConfig?.tag !== 'latest') {
    throw new Error(`Invalid publish target: ${name}`);
  }
  const expectedRepositoryUrl = 'https://github.com/haigeerlab/pwa-platform.git';
  if (
    pkg.repository?.type !== 'git' ||
    pkg.repository?.url !== expectedRepositoryUrl ||
    pkg.repository?.directory !== `packages/${name}`
  ) {
    throw new Error(`Invalid repository metadata: ${name}`);
  }
  if (!pkg.files?.includes('dist') || !existsSync(join(directory, 'README.md')) || readFileSync(join(directory, 'LICENSE'), 'utf8') !== license) {
    throw new Error(`Incomplete package files: ${name}`);
  }
  const shipsSkills = pkg.files.includes('skills');
  if (name === 'vite' ? !shipsSkills || !existsSync(join(directory, 'skills', 'pwa-onboarding', 'SKILL.md')) : shipsSkills) {
    throw new Error(`Unexpected skills packaging: ${name}`);
  }
  if (name === 'vite') {
    const skill = readFileSync(join(directory, 'skills', 'pwa-onboarding', 'SKILL.md'), 'utf8');
    if (skill.match(/metadata:\s*\n\s*version:\s*"([^"]+)"/)?.[1] !== version) {
      throw new Error(`Vite onboarding skill version differs from ${version}`);
    }
  }
  if (JSON.stringify(pkg.exports ?? {}).includes('skills')) {
    throw new Error(`Skills must not be exported: ${name}`);
  }
  // Docs are read online or from a repository copy, never shipped in a package (ADR-0045, 2026-09-30 addendum).
  if (pkg.files.includes('docs')) {
    throw new Error(`Docs must not ship in a package: ${name}`);
  }
  for (const [dependency, range] of Object.entries(pkg.dependencies ?? {})) {
    if (dependency.startsWith('@pwa-platform/')) {
      if (!expected.has(dependency) || !published.has(dependency) || range !== 'workspace:*') {
        throw new Error(`Unpublishable production dependency: ${name} -> ${dependency}`);
      }
    }
  }
  for (const entry of Object.values(pkg.exports ?? {})) {
    const targets = typeof entry === 'string' ? [entry] : Object.values(entry);
    for (const target of targets) {
      if (typeof target === 'string' && !existsSync(join(directory, target))) {
        throw new Error(`Missing export: ${name} ${target}`);
      }
    }
  }
  published.add(pkg.name);
}
for (const name of ['browser-test-harness', 'examples-browser-e2e', 'nuxt', 'push', 'offline-write', 'release-tools']) {
  const pkg = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
  if (pkg.private !== true) throw new Error(`Deferred package is public: ${name}`);
}
process.stdout.write(`Publish candidate metadata and built exports verified: ${published.size} packages\n`);
