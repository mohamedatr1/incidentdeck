#!/usr/bin/env node
/**
 * Bundle every source, docs, test and configuration file into one navigable
 * Markdown file.
 *
 * Usage:
 *   npm run bundle
 *   npm run bundle -- --out=all_project.md
 *   npm run bundle -- --no-lock
 *   node scripts/bundle-project.mjs --root=. --out=all_project.md
 *
 * Generated files, dependency caches, build outputs, databases, logs, backups
 * and local secrets are never included.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const args = new Map(
  process.argv.slice(2).map((arg) => {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    return match ? [match[1], match[2] ?? 'true'] : [arg, 'true'];
  }),
);

const ROOT = path.resolve(args.get('root') ?? '.');
const OUTPUT = path.resolve(ROOT, args.get('out') ?? 'all_project.md');
const INCLUDE_LOCK = !args.has('no-lock');
const MAX_BYTES = Number(args.get('max-bytes') ?? 2 * 1024 * 1024);

const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.cache',
  '.next',
  '.nuxt',
  '.output',
  '.parcel-cache',
  '.turbo',
  '.vite',
  'backups',
  'coverage',
  'data',
  'dist',
  'node_modules',
  'test-results',
  'tmp',
]);

const EXCLUDED_FILE_NAMES = new Set([
  'Thumbs.db',
  '.DS_Store',
  'all_project.md',
  'npm-debug.log',
  'yarn-error.log',
  'pnpm-debug.log',
]);

const BINARY_EXTENSIONS = new Set([
  '.7z', '.avif', '.bmp', '.db', '.db-shm', '.db-wal', '.dll', '.dylib', '.exe',
  '.flac', '.gif', '.gz', '.ico', '.jar', '.jpeg', '.jpg', '.lockb', '.mov',
  '.mp3', '.mp4', '.node', '.otf', '.pdf', '.png', '.so', '.sqlite', '.sqlite3',
  '.tar', '.tgz', '.ttf', '.wav', '.webm', '.webp', '.woff', '.woff2', '.zip',
]);

const LANGUAGE_BY_EXTENSION = new Map([
  ['.cjs', 'javascript'],
  ['.css', 'css'],
  ['.html', 'html'],
  ['.js', 'javascript'],
  ['.json', 'json'],
  ['.md', 'markdown'],
  ['.mjs', 'javascript'],
  ['.mts', 'typescript'],
  ['.ps1', 'powershell'],
  ['.scss', 'scss'],
  ['.sh', 'bash'],
  ['.sql', 'sql'],
  ['.svg', 'xml'],
  ['.toml', 'toml'],
  ['.ts', 'typescript'],
  ['.tsx', 'tsx'],
  ['.txt', 'text'],
  ['.xml', 'xml'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
]);

const skipped = {
  directories: [...EXCLUDED_DIRECTORIES].sort(),
  secrets: [],
  binary: [],
  oversized: [],
  generated: [],
};

const included = [];

function isSecretFile(relativePath, fileName) {
  if (fileName === '.env.example') return false;
  if (fileName === '.env') return true;
  if (fileName.startsWith('.env.')) return true;
  return /(^|\/)\.env$/.test(relativePath);
}

function isIgnoredFile(relativePath, fileName) {
  if (EXCLUDED_FILE_NAMES.has(fileName)) return true;
  if (path.resolve(ROOT, relativePath) === OUTPUT) return true;
  if (fileName.endsWith('.tsbuildinfo')) return true;
  if (/\.(log|tmp|temp|bak|orig|rej)$/i.test(fileName)) return true;
  if (/\.(db|db-wal|db-shm|sqlite|sqlite3)$/i.test(fileName)) return true;
  return false;
}

function shouldSkipDirectory(name) {
  return EXCLUDED_DIRECTORIES.has(name) || name.endsWith('.cache');
}

function isBinary(buffer, extension) {
  if (BINARY_EXTENSIONS.has(extension)) return true;
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  return sample.includes(0);
}

function languageFor(relativePath) {
  const fileName = path.basename(relativePath).toLowerCase();
  if (fileName === '.env.example') return 'dotenv';
  if (fileName === '.gitignore') return 'gitignore';
  if (fileName === 'dockerfile') return 'dockerfile';
  if (fileName === 'license' || fileName === 'license.md') return 'text';
  return LANGUAGE_BY_EXTENSION.get(path.extname(relativePath).toLowerCase()) ?? 'text';
}

function filePriority(relativePath) {
  if (!relativePath.includes('/')) {
    if (relativePath === 'README.md') return 0;
    if (relativePath === 'PROJECT_SUMMARY.md') return 1;
    if (relativePath === 'LICENSE') return 2;
    if (relativePath === '.env.example') return 3;
    if (relativePath === 'package.json') return 4;
    if (relativePath === 'package-lock.json') return 5;
    return 10;
  }
  if (relativePath.startsWith('docs/')) return 20;
  if (relativePath.startsWith('scripts/')) return 30;
  if (relativePath.startsWith('server/')) return 40;
  if (relativePath.startsWith('web/')) return 50;
  return 60;
}

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = path.join(directory, entry.name);
    const relativePath = path.relative(ROOT, absolute).split(path.sep).join('/');

    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) {
      if (shouldSkipDirectory(entry.name)) continue;
      walk(absolute);
      continue;
    }

    if (!entry.isFile()) continue;
    if (isIgnoredFile(relativePath, entry.name)) {
      skipped.generated.push(relativePath);
      continue;
    }
    if (isSecretFile(relativePath, entry.name)) {
      skipped.secrets.push(relativePath);
      continue;
    }
    if (!INCLUDE_LOCK && entry.name === 'package-lock.json') {
      skipped.generated.push(relativePath);
      continue;
    }

    const stat = fs.statSync(absolute);
    if (stat.size > MAX_BYTES) {
      skipped.oversized.push(`${relativePath} (${stat.size} bytes)`);
      continue;
    }

    const extension = path.extname(entry.name).toLowerCase();
    const buffer = fs.readFileSync(absolute);
    if (isBinary(buffer, extension)) {
      skipped.binary.push(relativePath);
      continue;
    }

    let content = buffer.toString('utf8');
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    included.push({
      relativePath,
      content,
      bytes: buffer.length,
      language: languageFor(relativePath),
    });
  }
}

function fenceFor(content) {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function anchor(index) {
  return `file-${String(index + 1).padStart(3, '0')}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

if (!fs.existsSync(ROOT) || !fs.statSync(ROOT).isDirectory()) {
  console.error(`Root directory not found: ${ROOT}`);
  process.exit(1);
}

walk(ROOT);
included.sort((a, b) => {
  const priority = filePriority(a.relativePath) - filePriority(b.relativePath);
  return priority !== 0 ? priority : a.relativePath.localeCompare(b.relativePath);
});

const totalBytes = included.reduce((sum, file) => sum + file.bytes, 0);
const generatedAt = new Date().toISOString();
const lines = [];

lines.push('# IncidentDeck — complete project bundle');
lines.push('');
lines.push(`Generated: **${generatedAt}**  `);
lines.push(`Root: \`${ROOT}\`  `);
lines.push(`Included files: **${included.length}**  `);
lines.push(`Included size: **${formatBytes(totalBytes)}**  `);
lines.push(`Output: \`${path.relative(ROOT, OUTPUT).split(path.sep).join('/')}\``);
lines.push('');
lines.push('This file contains the source, tests, configuration and documentation for IncidentDeck.');
lines.push('Dependency caches, build outputs, databases, logs, backups and local secrets are excluded.');
lines.push('');
lines.push('## Contents');
lines.push('');

let lastGroup = '';
for (const [index, file] of included.entries()) {
  const group = file.relativePath.includes('/') ? file.relativePath.split('/')[0] : 'Root';
  if (group !== lastGroup) {
    lines.push('');
    lines.push(`### ${group === 'Root' ? 'Root files' : `${group}/`}`);
    lastGroup = group;
  }
  lines.push(`- [\`${file.relativePath}\`](#${anchor(index)})`);
}

lines.push('');
lines.push('## Exclusions');
lines.push('');
lines.push(`Excluded directories: ${skipped.directories.map((name) => `\`${name}\``).join(', ')}.`);
if (skipped.secrets.length) {
  lines.push('');
  lines.push(`Local secret files skipped: ${skipped.secrets.map((name) => `\`${name}\``).join(', ')}.`);
}
if (skipped.binary.length) {
  lines.push('');
  lines.push(`Binary files skipped: ${skipped.binary.map((name) => `\`${name}\``).join(', ')}.`);
}
if (skipped.oversized.length) {
  lines.push('');
  lines.push(`Oversized files skipped: ${skipped.oversized.map((name) => `\`${name}\``).join(', ')}.`);
}
if (skipped.generated.length) {
  lines.push('');
  lines.push(`Generated/ignored files skipped: ${skipped.generated.map((name) => `\`${name}\``).join(', ')}.`);
}
lines.push('');
lines.push('---');
lines.push('');

for (const [index, file] of included.entries()) {
  const lineCount = file.content ? file.content.split(/\r?\n/).length : 0;
  const fence = fenceFor(file.content);
  lines.push(`<a id="${anchor(index)}"></a>`);
  lines.push('');
  lines.push(`## ${index + 1}. \`${file.relativePath}\``);
  lines.push('');
  lines.push(`*${formatBytes(file.bytes)} · ${lineCount} line${lineCount === 1 ? '' : 's'} · ${file.language}*`);
  lines.push('');
  lines.push(`${fence}${file.language}`);
  lines.push(file.content.endsWith('\n') ? file.content.slice(0, -1) : file.content);
  lines.push(fence);
  lines.push('');
}

fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
fs.writeFileSync(OUTPUT, `${lines.join('\n').trimEnd()}\n`, 'utf8');

console.log(`Bundled ${included.length} files (${formatBytes(totalBytes)}) into ${OUTPUT}`);
console.log(`Excluded ${skipped.secrets.length} secret file(s), ${skipped.binary.length} binary file(s), ${skipped.oversized.length} oversized file(s).`);
