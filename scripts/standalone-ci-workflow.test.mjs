import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

async function readText(relativePath) {
  return readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

function assertIncludesAll(text, values) {
  for (const value of values) {
    assert.match(text, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
}

describe('standalone ktx CI workflow', () => {
  it('runs package checks in parallel jobs from the repository root', async () => {
    const workflow = await readText('.github/workflows/ci.yml');

    assert.match(workflow, /^name: KTX CI/m);
    assertIncludesAll(workflow, [
      'permissions:',
      'contents: read',
      'pre-commit-checks:',
      'name: Pre-commit checks',
      'typescript-checks:',
      'name: TypeScript checks',
      'slow-cli-tests:',
      'name: Slow TypeScript tests',
      'cli-smoke-tests:',
      'name: CLI smoke tests',
      'python-checks:',
      'name: Python checks',
      'artifact-checks:',
      'name: Artifact checks',
      'name: Windows artifact checks',
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      'pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115',
      'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
      'node-version: "24"',
      'cache-dependency-path: "pnpm-lock.yaml"',
      'pnpm install --frozen-lockfile',
      'pnpm run check',
      'pnpm run build',
      'pnpm --filter @kaelio/ktx run test:slow',
      'pnpm run smoke',
      'actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0',
      'python-version: "3.13"',
      'astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951',
      'version: "0.14.0"',
      'cache-dependency-glob: "uv.lock"',
      'uv sync --all-packages --all-groups',
      'uv run pre-commit run --all-files',
      'uv sync --all-packages',
      'uv run pytest',
      'pnpm run artifacts:check',
    ]);

    assert.doesNotMatch(workflow, /sparse-checkout/);
    assert.doesNotMatch(workflow, /cd ktx/);
    assert.doesNotMatch(workflow, /ktx\/pnpm-lock\.yaml/);
    assert.doesNotMatch(workflow, /ktx\/uv\.lock/);
    assert.doesNotMatch(workflow, /run: pnpm run test:slow/);
  });

  it('uploads verified artifacts from root-relative paths', async () => {
    const workflow = await readText('.github/workflows/ci.yml');

    assertIncludesAll(workflow, [
      'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      'name: ktx-package-artifacts-${{ github.sha }}',
      'dist/artifacts/manifest.json',
      'dist/artifacts/npm/*.tgz',
      'dist/artifacts/python/*.whl',
      'dist/artifacts/python/*.tar.gz',
      'if-no-files-found: error',
      'retention-days: 7',
    ]);

    assert.doesNotMatch(workflow, /ktx\/dist\/artifacts/);
  });

  it('syncs injected workspace packages after package builds', async () => {
    const workspace = await readText('pnpm-workspace.yaml');

    assert.match(workspace, /syncInjectedDepsAfterScripts:\n\s+- build/);
  });
});
