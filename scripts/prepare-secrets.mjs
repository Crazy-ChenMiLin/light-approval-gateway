import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
const path = new URL('../.env.production', import.meta.url);
let values = {};
try {
  values = Object.fromEntries(
    (await readFile(path, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter((x) => x.includes('='))
      .map((x) => {
        const i = x.indexOf('=');
        return [x.slice(0, i), x.slice(i + 1)];
      }),
  );
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}
for (const key of ['APP_CRYPTO_KEY', 'DEMO_CALLBACK_SECRET'])
  values[key] ||= randomBytes(32).toString('hex');
await writeFile(
  path,
  Object.entries(values)
    .map(([k, v]) => k + '=' + v)
    .join('\n') + '\n',
);
console.log('Deployment secrets prepared in an ignored local environment file.');
