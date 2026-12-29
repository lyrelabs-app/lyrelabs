// scripts/readme.test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { publishReadme, readmeShots } from './readme.mjs';

test('Showcase figures use both standalone palettes and the requested language', async (t) => {
    const checkout = await mkdtemp(join(tmpdir(), 'showcase-'));
    t.after(() => rm(checkout, { force: true, recursive: true }));
    const app = join(checkout, 'texlyre');
    const media = join(checkout, 'media');
    const themes = { light: 'ocean-light', dark: 'ocean-dark' };
    await mkdir(app);
    const names = ['slides', 'bibliography'];
    await writeFile(
        join(app, 'README.md'),
        names
            .map(
                (name) =>
                    `<picture><source srcset="showcase/${name}-dark.png"><img src="showcase/${name}-light.png"></picture>`,
            )
            .join('\n'),
    );
    const figures = readmeShots(checkout, 'texlyre');
    assert.equal(figures.length, names.length);
    for (const [mode, palette] of Object.entries(themes)) {
        const folder = join(media, 'apps/texlyre/screenshots/variants', palette, 'de');
        await mkdir(folder, { recursive: true });
        for (const name of names) await writeFile(join(folder, name + '.png'), name + mode);
    }
    publishReadme(media, 'texlyre', figures, themes, 'de');
    for (const name of names)
        for (const mode of Object.keys(themes))
            assert.equal(
                await readFile(join(app, 'showcase', name + '-' + mode + '.png'), 'utf8'),
                name + mode,
            );
    assert.throws(
        () => publishReadme(media, 'texlyre', figures, themes, 'en'),
        /Missing README screenshot/,
    );
});
