import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIVATE_PACKAGES, PUBLIC_PACKAGES, REPOSITORY_URL } from './public-packages.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const expected = new Set(PUBLIC_PACKAGES.map((name) => `@pwa-platform/${name}`));
const version = JSON.parse(readFileSync(join(root, 'packages', 'contracts', 'package.json'), 'utf8')).version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version)) {
  throw new Error(`Invalid public package version: ${version}`);
}
const license = readFileSync(join(root, 'packages', 'contracts', 'LICENSE'), 'utf8');
const published = new Set();

function collectExportTargets(node, targets = []) {
  if (typeof node === 'string') {
    targets.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectExportTargets(item, targets);
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) collectExportTargets(value, targets);
  }
  return targets;
}

for (const name of PUBLIC_PACKAGES) {
  const directory = join(root, 'packages', name);
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (pkg.name !== `@pwa-platform/${name}` || pkg.version !== version || pkg.private === true || pkg.license !== 'MIT') {
    throw new Error(`Invalid publish metadata: ${name}`);
  }
  if (pkg.publishConfig?.registry !== 'https://registry.npmjs.org/' || pkg.publishConfig?.access !== 'public' || pkg.publishConfig?.tag !== 'latest') {
    throw new Error(`Invalid publish target: ${name}`);
  }
  if (
    pkg.repository?.type !== 'git' ||
    pkg.repository?.url !== REPOSITORY_URL ||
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
  for (const target of collectExportTargets(pkg.exports ?? {})) {
    const resolvedTarget = join(directory, target);
    if (!existsSync(resolvedTarget) || !statSync(resolvedTarget).isFile()) {
      throw new Error(`Missing or non-file export: ${name} ${target}`);
    }
  }
  published.add(pkg.name);
}
for (const name of PRIVATE_PACKAGES) {
  const pkg = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
  if (pkg.private !== true) throw new Error(`Deferred package is public: ${name}`);
}
process.stdout.write(`Publish candidate metadata and built exports verified: ${published.size} packages\n`);
