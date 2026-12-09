import fs from 'node:fs';
import path from 'node:path';

const source = path.resolve('server/src/db/migrations');
const target = path.resolve('dist/server/db/migrations');
fs.mkdirSync(target, { recursive: true });
for (const file of fs.readdirSync(source)) {
  if (file.endsWith('.sql')) {
    fs.copyFileSync(path.join(source, file), path.join(target, file));
  }
}
console.log(`Copied migrations to ${target}`);
