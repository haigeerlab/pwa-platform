import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planWorkspaceCommands, readWorkspacePackageNames } from './run-workspace.mjs';

test('default full workspace operations run implicit build first', () => {
  assert.deepEqual(planWorkspaceCommands({ operation: 'test' }), [
    ['--recursive', 'run', 'build'],
    ['--recursive', '--no-bail', 'run', 'test'],
  ]);
  assert.deepEqual(planWorkspaceCommands({ operation: 'test:browser' }), [
    ['--recursive', 'run', 'build'],
    ['--recursive', '--no-bail', '--workspace-concurrency=1', 'run', 'test:browser'],
  ]);
  assert.deepEqual(planWorkspaceCommands({ operation: 'build' }), [
    ['--recursive', 'run', 'build'],
  ]);
});

test('skips implicit build when PWA_SKIP_IMPLICIT_BUILD=1 or --no-build is passed', () => {
  assert.deepEqual(
    planWorkspaceCommands({ operation: 'typecheck', env: { PWA_SKIP_IMPLICIT_BUILD: '1' } }),
    [['--recursive', '--no-bail', 'run', 'typecheck']],
  );
  assert.deepEqual(
    planWorkspaceCommands({ operation: 'test', args: ['--no-build', '--filter', '@pwa-platform/core'] }),
    [['--filter', '@pwa-platform/core', '--fail-if-no-match', 'run', 'test']],
  );
  assert.deepEqual(
    planWorkspaceCommands({ operation: 'test', args: ['--', '--no-build'] }),
    [['--recursive', '--no-bail', 'run', 'test']],
  );
});

test('installs webkit and firefox once for test:browser:engines unless PWA_SKIP_PLAYWRIGHT_INSTALL=1', () => {
  assert.deepEqual(
    planWorkspaceCommands({ operation: 'test:browser:engines' }),
    [
      ['--recursive', 'run', 'build'],
      ['--filter', '@pwa-platform/sw-runtime', 'exec', 'playwright', 'install', 'webkit', 'firefox'],
      ['--recursive', '--no-bail', '--workspace-concurrency=1', 'run', 'test:browser:engines'],
    ],
  );
  assert.deepEqual(
    planWorkspaceCommands({
      operation: 'test:browser:engines',
      env: { PWA_SKIP_IMPLICIT_BUILD: '1', PWA_SKIP_PLAYWRIGHT_INSTALL: '1' },
    }),
    [['--recursive', '--no-bail', '--workspace-concurrency=1', 'run', 'test:browser:engines']],
  );
});

test('supports sharded PWA_WORKSPACE_FILTERS and rejects typos or conflicts', () => {
  const names = readWorkspacePackageNames();
  assert.equal(names.has('@pwa-platform/vite'), true);

  assert.deepEqual(
    planWorkspaceCommands({
      operation: 'test:browser',
      env: {
        PWA_SKIP_IMPLICIT_BUILD: '1',
        PWA_WORKSPACE_FILTERS: '@pwa-platform/vite, @pwa-platform/entry-resilience',
      },
      workspacePackageNames: names,
    }),
    [[
      '--filter',
      '@pwa-platform/vite',
      '--filter',
      '@pwa-platform/entry-resilience',
      '--no-bail',
      '--workspace-concurrency=1',
      'run',
      'test:browser',
    ]],
  );

  assert.throws(
    () =>
      planWorkspaceCommands({
        operation: 'test:browser',
        env: { PWA_WORKSPACE_FILTERS: '@pwa-platform/nonexistent' },
        workspacePackageNames: names,
      }),
    /Unknown workspace package/,
  );

  assert.throws(
    () =>
      planWorkspaceCommands({
        operation: 'test:browser',
        args: ['--filter', '@pwa-platform/vite'],
        env: { PWA_WORKSPACE_FILTERS: '@pwa-platform/vite' },
        workspacePackageNames: names,
      }),
    /Cannot combine --filter with PWA_WORKSPACE_FILTERS/,
  );
});
