import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function readJson(path) {
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

function checkPlugin(dir) {
  const manifest = readJson(join(dir, 'package.json'));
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
    if (typeof expected !== 'string' || !expected) {
      throw new Error(`${dir}/package.json.${field}: got ${JSON.stringify(expected)}; expected a non-empty string`);
    }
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
