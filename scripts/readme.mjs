// scripts/readme.mjs
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// These repositories document features in the combined workspace.
const workspace = [
    'examples',
    'chelys-recipes',
    'lyrelabs-python',
    'lyrelabs.github.io',
    'ide-extension_puter-everything',
];

export function readmeShots(checkout, id) {
    const roots = [join(checkout, id)];
    if (id === 'lyrelabs') {
        roots.push(...workspace.map((name) => join(checkout, name)));
        if (existsSync(join(checkout, '.gitmodules'))) roots.push(checkout);
    }
    return roots.flatMap((root) => {
        const readme = readFileSync(join(root, 'README.md'), 'utf8');
        const shots = new Set();
        for (const [, shot] of readme.matchAll(/src="showcase\/([a-z0-9-]+)-light\.png"/g)) {
            if (!readme.includes(`srcset="showcase/${shot}-dark.png"`))
                throw Error(`Missing dark figure for ${shot} in ${root}`);
            shots.add(shot);
        }
        if (!shots.size) throw Error('No showcase figures in ' + root);
        return [...shots].map((shot) => ({ root, shot }));
    });
}

export function publishReadme(media, id, shots, themes, language) {
    const directory = join(media, ...(id === 'lyrelabs' ? [] : ['apps', id]), 'screenshots');
    const files = [];
    for (const { root, shot } of shots) {
        const target = join(root, 'showcase');
        for (const mode of ['dark', 'light']) {
            const theme = themes[mode];
            const variant =
                theme === 'dark' && language === 'en' ? [] : ['variants', theme, language];
            const source = join(directory, ...variant, shot + '.png');
            if (!existsSync(source)) throw Error('Missing README screenshot ' + source);
            files.push({ source, target, name: `${shot}-${mode}.png` });
        }
    }
    for (const { source, target, name } of files) {
        mkdirSync(target, { recursive: true });
        copyFileSync(source, join(target, name));
    }
}
