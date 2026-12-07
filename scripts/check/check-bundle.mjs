/**
 * Guards the built extension against MV3 remotely hosted code rejections.
 *
 * Chrome Web Store rejects packages under Blue Argon whenever the compiled
 * bundle contains references to remote code CDNs, even when those URLs are
 * dead code or overwritten before first use. `wxt.config.ts` strips the known
 * upstream defaults during bundling, and this check scans the finished build
 * so no dependency update or new import can quietly slip a CDN URL back in.
 *
 * Run against a built output directory: `pnpm check:bundle [dir]`.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const BANNED_CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'esm.sh',
  'cdn.skypack.dev',
];

const SCANNED_EXTENSIONS = /\.(?:[cm]?js|html)$/i;

const rootDir = process.argv[2] ?? '.output/chrome-mv3';

async function collectFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath)));
    } else if (entry.isFile() && SCANNED_EXTENSIONS.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

let files;
try {
  files = await collectFiles(rootDir);
} catch (error) {
  console.error(`cannot read ${rootDir}: ${error.message}`);
  console.error('build the extension first (pnpm build)');
  process.exit(1);
}

if (files.length === 0) {
  console.error(`no built script or html files found under ${rootDir}`);
  process.exit(1);
}

const problems = [];

for (const file of files) {
  const contents = await readFile(file, 'utf8');
  for (const host of BANNED_CDN_HOSTS) {
    const index = contents.indexOf(host);
    if (index === -1) continue;
    const snippet = contents
      .slice(Math.max(0, index - 40), Math.min(contents.length, index + host.length + 60))
      .replace(/\s+/g, ' ');
    problems.push(`${relative(rootDir, file)} references ${host}: ...${snippet}...`);
  }
}

if (problems.length > 0) {
  console.error(`bundle check failed for ${rootDir}:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(`bundle check passed for ${rootDir} (${files.length} files scanned)`);
