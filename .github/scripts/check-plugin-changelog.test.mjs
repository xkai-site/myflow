import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-changelog.mjs', import.meta.url));
const header = '# Changelog\n\nAll notable changes to this project are documented in this file.';
const unreleased = `${header}\n\n## [Unreleased]\n\n`;
const pending = `${unreleased}### Added\n\n- 新增命令。\n`;
const note = '\n\n### Fixed\n\n- 修复更新提醒。\n';
const current = `## [1.10.0]${note}`;
const older = `## [1.9.8] - 2026-01-02${note}`;

function check(t, changelog, expectedError, release = false) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-changelog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.10.0' }));
  if (changelog !== undefined) writeFileSync(join(dir, 'CHANGELOG.md'), changelog);

  const args = release ? [script, dir, '--release'] : [script, dir];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.ifError(result.error);
  if (expectedError) {
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(join(dir, 'CHANGELOG.md')), result.stderr);
    assert.match(result.stderr, expectedError);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
}

test('normal check allows pending notes without a current release section', t => {
  check(t, pending + '\n' + older);
});

test('normal check allows a new changelog without release history', t => {
  check(t, unreleased);
});

test('reject a missing CHANGELOG.md', t => {
  check(t, undefined, /ENOENT/);
});

test('reject invalid UTF-8', t => {
  check(t, Buffer.concat([Buffer.from(unreleased), Buffer.from([0xc3, 0x28])]), /valid UTF-8/);
});

test('require the main heading', t => {
  check(t, '## [Unreleased]\n', /# Changelog as the main title/);
});

test('require Unreleased as the first section', t => {
  check(t, `${header}\n\n${current}`, /first section must be ## \[Unreleased\]/);
});

test('reject a second Unreleased section', t => {
  check(t, `${unreleased}${current}\n## [Unreleased]\n`, /duplicate \[Unreleased\]/);
});

for (const heading of ['## [1.010.0]', '## [1.10.0', '## [1.10.0-beta]', '##[1.10.0]', '  ## [1.10.0]']) {
  test(`reject invalid version heading: ${heading}`, t => {
    check(t, unreleased + heading + note, /invalid version heading/);
  });
}

test('reject duplicate versions even with different dates', t => {
  check(t, `${unreleased}${current}\n## [1.10.0] - 2026-03-02${note}`, /duplicate version 1\.10\.0/);
});

test('reject versions out of descending order', t => {
  check(t, `${unreleased}${older}\n${current}`, /descending order/);
});

test('reject versions newer than the manifest so Pi cannot show them early', t => {
  check(t, `${unreleased}## [1.11.0]${note}`, /newer than package\.json version/);
});

test('reject Unreleased nested under a published version', t => {
  check(t, `${unreleased}${current}\n### [Unreleased]\n\n- Pending change.\n`, /pending changes/);
});

for (const [description, body] of [
  ['no body', ''],
  ['empty category and bullet', '\n\n### Fixed\n\n- \n'],
  ['hidden bullet', '\n\n<!--\n- Still drafting.\n-->\n'],
]) {
  test(`reject a release section with ${description}`, t => {
    check(t, `${unreleased}## [1.10.0]${body}`, /must have at least one change bullet/);
  });
}

test('release check requires notes for exactly the manifest version', t => {
  check(t, unreleased + older, /missing release notes for package\.json version 1\.10\.0/, true);
});

test('release check rejects pending notes even when the version matches', t => {
  check(t, `${pending}\n${current}`, /\[Unreleased\] must be empty/, true);
});

test('release check accepts an archived current version and empty Unreleased', t => {
  check(t, unreleased + current, undefined, true);
});

test('release check accepts numerically descending history and Windows line endings', t => {
  check(t, `${unreleased}${current}\n${older}`.replaceAll('\n', '\r\n'), undefined, true);
});
