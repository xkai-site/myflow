import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

function readJson(path) {
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

function checkExtensions(dir, manifestPath, entries) {
  const field = `${manifestPath}.pi.extensions`;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`${field}: expected a non-empty array of extension paths`);
  }

  const root = realpathSync.native(dir);
  const seen = new Set();
  for (const [index, entry] of entries.entries()) {
    const location = `${field}[${index}]: ${JSON.stringify(entry)}`;
    // CI 要求显式且跨平台的入口文件路径，不使用 Pi 的 glob 或启用/禁用模式。
    if (typeof entry !== 'string' || !entry || entry !== entry.trim() ||
        /^[\/!+-]/.test(entry) || /[\\:*?\0]/.test(entry) || entry.split('/').includes('..')) {
      throw new Error(`${location}; expected a package-relative file path without traversal or patterns`);
    }

    let target;
    try {
      target = realpathSync.native(resolve(root, entry));
    } catch (error) {
      throw new Error(`${location}; cannot resolve entry: ${error.message}`);
    }
    const fromRoot = relative(root, target);
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error(`${location}; entry resolves outside the package`);
    }
    if (!statSync(target).isFile()) {
      throw new Error(`${location}; expected an existing file`);
    }
    if (seen.has(target)) {
      throw new Error(`${location}; duplicate extension entry`);
    }
    seen.add(target);
  }
}

function checkPlugin(dir) {
  const manifestPath = join(dir, 'package.json');
  const manifest = readJson(manifestPath);
  for (const field of ['name', 'version']) {
    const value = manifest?.[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${manifestPath}.${field}: got ${JSON.stringify(value)}; expected a non-empty string`);
    }
  }
  checkExtensions(dir, manifestPath, manifest?.pi?.extensions);
  const lockPath = join(dir, 'package-lock.json');
  let lock;
  try {
    lock = readJson(lockPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // peerDependencies 由 Pi 宿主提供，不触发 npm ci。
    const requiredBy = ['dependencies', 'devDependencies', 'optionalDependencies']
      .filter(field => Object.keys(manifest[field] ?? {}).length > 0);
    if (requiredBy.length) {
      throw new Error(`${lockPath}: missing; expected a lockfile for ${requiredBy.join(', ')}`);
    }
    return;
  }

  for (const field of ['name', 'version']) {
    const expected = manifest[field];
    for (const [prefix, pkg] of [['', lock], ['.packages[""]', lock?.packages?.['']]]) {
      const actual = pkg?.[field];
      if (actual !== expected) {
        throw new Error(`${lockPath}${prefix}.${field}: got ${JSON.stringify(actual)}; expected ${JSON.stringify(expected)} from package.json`);
      }
    }
  }
}

try {
  if (process.argv.length !== 3) throw new Error('Usage: node check-plugin-lock.mjs <plugin-directory>');
  checkPlugin(resolve(process.argv[2]));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
