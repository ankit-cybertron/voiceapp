// Bump the app version by one patch point: 0.1.0 -> 0.1.1 -> 0.1.2 ...
// Run before every push: npm run version:bump
// Updates package.json (single source of truth, shown in the app) and the
// matching version fields in package-lock.json. No dependencies.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkgPath = join(root, 'package.json');
const lockPath = join(root, 'package-lock.json');

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version ?? '');
if (!match) {
  console.error(`Cannot bump version "${pkg.version}": expected x.y.z`);
  process.exit(1);
}
const next = `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;

pkg.version = next;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
lock.version = next;
if (lock.packages?.['']) lock.packages[''].version = next;
writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');

console.log(`Version bumped: ${match[0]} -> ${next}`);
