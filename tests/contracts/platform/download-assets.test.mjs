// tests/contracts/platform/download-assets.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { digestBuffer, parseChecksum, resolveSafeDest } from '../../../scripts/build/asset-io.mjs';

const root = resolve(import.meta.dirname, '../../..');

test('centralized download helpers parse checksums, compute digests and enforce vendor boundaries', () => {
    const sha256 = digestBuffer(Buffer.from('lyrelabs'), 'sha256');
    assert.equal(sha256.length, 64);
    const gitSha1 = digestBuffer(Buffer.from('lyrelabs'), 'git-sha1');
    assert.equal(gitSha1.length, 40);

    const parsed = parseChecksum(`${sha256}  archive.tar.gz\n`, 'archive.tar.gz', 'sha256');
    assert.equal(parsed, sha256);
    assert.throws(() => parseChecksum('invalid', 'archive.tar.gz', 'sha256'), /No SHA256 checksum/);

    const safe = resolveSafeDest(root, 'app/vendor/GNMModel.js');
    assert.ok(safe.endsWith('app/vendor/GNMModel.js'));
    assert.throws(() => resolveSafeDest(root, 'src/escape.js'), /escapes app\/vendor/);
});

test('all core and recipe browser-assets manifests follow the declarative contract', async () => {
    const { assets } = JSON.parse(readFileSync(join(root, 'downloads.json'), 'utf8'));
    assert.ok(assets.length > 0);
    assert.equal(new Set(assets.map((asset) => asset.id)).size, assets.length);
    for (const asset of assets) {
        if (asset.recipe) {
            const source = join(root, 'src/recipes/packages', asset.recipe);
            const recipe = JSON.parse(readFileSync(join(source, 'recipe.json'), 'utf8'));
            const spec = JSON.parse(readFileSync(join(source, 'browser-assets.json'), 'utf8'));
            assert.equal(recipe.id, asset.recipe);
            assert.equal(spec.id, asset.id);
            assert.equal(spec.version, asset.version);
        }
        if (asset.provider) {
            const file = join(root, 'scripts/build/adapters', asset.provider + '.mjs');
            const module = await import(pathToFileURL(file).href);
            assert.equal(typeof module.stage, 'function', asset.provider);
        }
    }
    const recipesRoot = join(root, 'src/recipes/packages');
    const ids = new Set();
    const kinds = new Set(['file', 'zip', 'tar.gz', 'npm', 'build']);
    let foundGnm = false;

    for (const entry of readdirSync(recipesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifestPath = join(recipesRoot, entry.name, 'browser-assets.json');
        let spec;
        try {
            spec = JSON.parse(readFileSync(manifestPath, 'utf8'));
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        assert.match(spec.id, /^[a-z][a-z0-9-]+$/);
        assert.equal(ids.has(spec.id), false, `Duplicate browser asset id: ${spec.id}`);
        ids.add(spec.id);
        assert.ok(kinds.has(spec.kind), `Unsupported asset kind in ${entry.name}: ${spec.kind}`);
        if (spec.id === 'gnm') {
            foundGnm = true;
            assert.equal(spec.kind, 'file');
            assert.equal(spec.dest, 'app/vendor/GNMModel.js');
            assert.equal(spec.algorithm, 'git-sha1');
        }
    }
    assert.equal(foundGnm, true, 'GNM must be declared via lyrelabs.gnm/browser-assets.json');
});
