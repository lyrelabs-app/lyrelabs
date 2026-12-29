// scripts/site-repositories.mjs
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const { version, dependencies } = read('package.json');
const { examples } = read('lyrelabs.packs.json');

export { version };
export const repositories = new Set([
    ...Object.values(dependencies)
        .filter((url) => url.startsWith('file:../'))
        .map((url) => basename(url)),
    basename(examples.localOverride),
    'chelys-recipes',
    'lyrelabs.github.io',
]);
