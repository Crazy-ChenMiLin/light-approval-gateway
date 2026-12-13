import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
const root = new URL('./', import.meta.url),
  pages = {};
for (const [folder, name] of [
  ['history', 'DASHBOARD_HTML'],
  ['studio', 'STUDIO_HTML'],
  ['demo', 'DEMO_HTML'],
]) {
  const base = new URL('web/' + folder + '/', root);
  const [html, css, js] = await Promise.all(
    ['index.html', 'style.css', 'app.js'].map((file) => readFile(new URL(file, base), 'utf8')),
  );
  pages[name] = html
    .replace('/* STYLES */', () => css)
    .replace('/* SCRIPT */', () => js.replace(/<\/script/gi, '<\\/script'));
}
await mkdir(new URL('src/generated/', root), { recursive: true });
await mkdir(new URL('dist/', root), { recursive: true });
await writeFile(
  new URL('src/generated/pages.js', root),
  Object.entries(pages)
    .map(([k, v]) => 'export const ' + k + '=' + JSON.stringify(v) + ';')
    .join('\n'),
);
await build({
  entryPoints: ['src/index.js'],
  outfile: 'worker.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
await build({
  entryPoints: ['src/demo/index.js'],
  outfile: 'dist/demo-worker.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
console.log('Built approval Worker and mock website from modular sources.');
