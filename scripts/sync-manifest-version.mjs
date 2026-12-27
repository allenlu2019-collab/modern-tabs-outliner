import { readFile, writeFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const manifestUrl = new URL('../public/manifest.json', import.meta.url);
const source = await readFile(manifestUrl, 'utf8');
const manifest = JSON.parse(source);
if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || !manifest.version) {
  throw new Error('A three-part Chrome extension version is required');
}
await writeFile(manifestUrl, source.replace(/("version"\s*:\s*")[^"]*(")/, (_match, before, after) => before + pkg.version + after));
