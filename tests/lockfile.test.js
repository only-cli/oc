import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

// The Claude Code plugin installer skips the npm install when the root entry of
// package-lock.json disagrees with package.json, so no runtime dependency is
// installed at all. A Dependabot bump once left impers under both
// `dependencies` and `optionalDependencies` of the lockfile.
test('the root entry of package-lock.json lists the same dependencies as package.json', () => {
  const pkg = read('package.json');
  const root = read('package-lock.json').packages[''];
  for (const field of ['dependencies', 'optionalDependencies']) {
    assert.deepEqual(root[field] ?? {}, pkg[field] ?? {}, `${field} differ`);
  }
});
