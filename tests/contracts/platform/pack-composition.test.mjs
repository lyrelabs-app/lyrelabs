// tests/contracts/platform/pack-composition.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkBoundaries } from '../../../scripts/audit/check-plugin-boundaries.mjs';
import { mergeDownloads } from '../../../scripts/cli/downloads.mjs';
import { disabledPlugins, excludedSources } from '../../../scripts/cli/plugins.mjs';

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'lyrelabs-packs-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const packs = ['core', 'instruments'].map((id) => {
        const root = join(dir, id);
        mkdirSync(join(root, 'packages/pack-sdk'), { recursive: true });
        writeFileSync(join(root, 'lyrelabs.pack.ts'), 'export default {};');
        writeFileSync(join(root, 'packages/pack-sdk/modules.json'), '{}');
        return { id, root, pkg: {} };
    });
    return { packs };
}

test('the workbench mounts each recipe and workspace page once', async () => {
    const { builtinCatalogue } = await import('../../../app/src/catalogue/builtins.js');
    const { contentPages } = await import('../../../app/src/workspace/pages.js');
    const ids = new Set(builtinCatalogue.recipes.map((recipe) => recipe.id));
    assert.equal(ids.size, builtinCatalogue.recipes.length);
    assert.ok(ids.size >= 113);
    assert.ok(ids.has('texlyre.publication'));
    assert.equal(contentPages.length, new Set(contentPages).size);
    for (const id of ['flows', 'explore', 'evaluation', 'experiments', 'cad', 'circuits'])
        assert.ok(contentPages.includes(id), id);
    const { providers } = JSON.parse(readFileSync('composition.json', 'utf8'));
    assert.equal(providers['quarto.executor.python'], 'codelyre');
    assert.equal(providers['publication.compiler'], 'texlyre');
    assert.equal(providers['cad.mesh-import'], 'cadlyre');
});

test('shared assets stage once and mismatched release pins stop composition', (t) => {
    const ctx = fixture(t);
    const spec = {
        id: 'reader',
        version: '1.0.0',
        source: 'url',
        url: 'https://example.org/file',
        sha256: 'a'.repeat(64),
        target: 'vendor/reader',
    };
    function pin(index, asset) {
        writeFileSync(
            join(ctx.packs[index].root, 'downloads.json'),
            JSON.stringify({ schemaVersion: 1, assets: [asset] }),
        );
    }
    pin(0, spec);
    pin(1, { sha256: spec.sha256, ...spec });
    assert.equal(mergeDownloads(ctx).assets.length, 1);
    for (const mismatch of [{ version: '2.0.0' }, { sha256: 'b'.repeat(64) }]) {
        pin(1, { ...spec, ...mismatch });
        assert.throws(() => mergeDownloads(ctx), /Asset conflict/);
    }
});

test('cross-pack imports, escaped paths and private SDK paths fail the boundary check', (t) => {
    const ctx = fixture(t);
    const file = join(ctx.packs[1].root, 'packages', 'instrument.ts');
    writeFileSync(file, "import type { LyreLabsPack } from '@lyrelabs/core/pack-sdk';");
    checkBoundaries(ctx);
    for (const source of [
        "export * from '@lyrelabs/data';",
        "import type { Data } from '@lyrelabs/core/src/private.js';",
        "import { Data } from '@lyrelabs/core/sdk/unknown.js';",
        "const load=()=>import('../../core/src/private.js');",
        "const load=()=>import( /* lazy */ '@lyrelabs/codelyre/private');",
    ]) {
        writeFileSync(file, source);
        assert.throws(() => checkBoundaries(ctx), /Pack boundary violations/);
    }
});

test('plugin removal follows dependency chains without hiding independent tools', () => {
    const plugins = new Map([
        ['viewer', { requires: ['library'] }],
        ['library', { requires: ['editor'] }],
        ['other', {}],
    ]);
    const removed = disabledPlugins(plugins, ['editor']);
    assert.deepEqual([...removed].sort(), ['editor', 'library', 'viewer']);
    const pack = {
        pluginSources: { viewer: ['packages/renderer'], other: ['packages/independent'] },
        extension: { entryDir: 'packages/addon' },
        migrations: ['packages/import'],
    };
    const config = {
        auth: {
            legacyRuntimeOverrides: { indexedDbMigrationAdapter: './packages/import/start.ts' },
        },
    };
    assert.deepEqual(excludedSources(pack, new Set(['other']), config, false), [
        'packages/renderer/',
        'packages/addon/',
    ]);
    assert.deepEqual(excludedSources(pack, new Set(['other', 'viewer']), { auth: {} }, true), [
        'packages/import/',
    ]);
});
