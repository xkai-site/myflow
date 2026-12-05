import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const number = '(?:0|[1-9][0-9]*)';
const stableVersion = `${number}\\.${number}\\.${number}`;
const versionPattern = new RegExp(`^${stableVersion}$`);
const versionHeading = new RegExp(`^## \\[(${stableVersion})\\](?: - \\d{4}-\\d{2}-\\d{2})?$`);
const unreleasedHeading = '## [Unreleased]';

function versionParts(version) {
  if (typeof version !== 'string' || !versionPattern.test(version)) return undefined;
  const parts = version.split('.').map(Number);
  // Pi 按数字比较版本，超出安全整数范围的版本无法可靠区分。
  return parts.every(Number.isSafeInteger) ? parts : undefined;
}

function compareVersions(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function readChangelog(path) {
  const bytes = readFileSync(path);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${path}: expected valid UTF-8 text`);
  }
  if (text.includes('\0')) throw new Error(`${path}: expected text without NUL bytes`);
  return text;
}

function checkPlugin(dir, release) {
  const manifestPath = join(dir, 'package.json');
  let version;
  try {
    ({ version } = JSON.parse(readFileSync(manifestPath, 'utf8')));
  } catch (error) {
    throw new Error(`${manifestPath}: ${error.message}`);
  }
  const current = versionParts(version);
  if (!current) throw new Error(`${manifestPath}: expected a stable X.Y.Z version`);

  const path = join(dir, 'CHANGELOG.md');
  const lines = readChangelog(path).split(/\r?\n/).map(line => line.trimEnd());
  if (lines.find(Boolean) !== '# Changelog') throw new Error(`${path}: expected # Changelog as the main title`);

  // Pi 的记录以未缩进的二级标题分隔；也捕获缩进或缺少空格的疑似标题，以免漏掉坏格式。
  const sections = [];
  for (const [index, line] of lines.entries()) {
    if (/^[ \t]*##(?!#)/.test(line)) {
      sections.push({ heading: line, lineNumber: index + 1, body: [] });
    } else {
      sections.at(-1)?.body.push(line);
    }
  }
  const [unreleased, ...history] = sections;
  if (unreleased?.heading !== unreleasedHeading) {
    throw new Error(`${path}: first section must be ${unreleasedHeading}`);
  }

  const versions = new Set();
  let previous;
  for (const { heading, lineNumber, body } of history) {
    const location = `${path}:${lineNumber}`;
    if (heading === unreleasedHeading) throw new Error(`${location}: duplicate [Unreleased] section`);
    const entry = heading.match(versionHeading)?.[1];
    const parts = versionParts(entry);
    if (!parts) throw new Error(`${location}: invalid version heading; expected ## [X.Y.Z] optionally followed by ' - YYYY-MM-DD'`);
    if (versions.has(entry)) throw new Error(`${location}: duplicate version ${entry}`);
    if (previous && compareVersions(previous, parts) <= 0) {
      throw new Error(`${location}: versions must be in descending order`);
    }
    // Pi 会展示所有比已见版本更新的记录，不会按当前清单版本截断。
    if (compareVersions(parts, current) > 0) {
      throw new Error(`${location}: version ${entry} is newer than package.json version ${version}; use [Unreleased]`);
    }

    const content = body.join('\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    if (/^[ \t]*#{3,6}\s+\[?Unreleased\]?(?=\s|$)/im.test(content)) {
      throw new Error(`${location}: keep pending changes in the top-level [Unreleased] section`);
    }
    if (!/^- +.*[\p{L}\p{N}]/mu.test(content)) {
      throw new Error(`${location}: version ${entry} must have at least one change bullet`);
    }
    versions.add(entry);
    previous = parts;
  }

  if (release && !versions.has(version)) throw new Error(`${path}: missing release notes for package.json version ${version}`);
  if (release && unreleased.body.some(Boolean)) throw new Error(`${path}: [Unreleased] must be empty for release`);
}

try {
  const [dir, mode, ...extra] = process.argv.slice(2);
  if (!dir || (mode !== undefined && mode !== '--release') || extra.length) {
    throw new Error('Usage: node check-plugin-changelog.mjs <plugin-directory> [--release]');
  }
  checkPlugin(resolve(dir), mode === '--release');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
