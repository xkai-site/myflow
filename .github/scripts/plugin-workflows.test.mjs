import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function workflow(name) {
  return readFileSync(new URL(`../workflows/${name}.yml`, import.meta.url), 'utf8');
}

const regular = ['windows-2025', 'ubuntu-24.04'];
const macOS = ['macos-15'];

for (const [name, expected] of [
  ['plugin-ci', regular],
  ['plugin-macos-compatibility', macOS],
  ['release-plugin', [...regular, ...macOS]],
]) {
  test(`${name} uses the expected platforms and release checks`, () => {
    const source = workflow(name);
    assert.match(source, /^    uses: \.\/\.github\/workflows\/test-plugin\.yml$/m);
    const platforms = source.match(/^      platforms: '(.+)'$/m);
    assert.ok(platforms, 'Missing platform matrix');
    assert.deepEqual(JSON.parse(platforms[1]).sort(), expected.toSorted());
    assert.equal(/^      release: true$/m.test(source), name === 'release-plugin');
  });
}

test('the shared workflow uses the caller matrix and defaults to ordinary checks', () => {
  const source = workflow('test-plugin');
  assert.ok(source.includes('os: ${{ fromJSON(inputs.platforms) }}'));
  assert.ok(source.includes('runs-on: ${{ matrix.os }}'));
  assert.match(source, /^      release:\r?\n(?:        .*\r?\n)*?        default: false$/m);
});

test('publishing depends on the release tests', () => {
  assert.match(workflow('release-plugin'), /^  publish:\r?\n    needs: test$/m);
});
