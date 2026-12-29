// tests/examples/workspace/example-asset-ownership.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

function paths(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? paths(join(dir, entry.name)) : [join(dir, entry.name)],
    );
}

test('only public example families are staged and gallery assets are exact source copies', () => {
    assert.deepEqual(readdirSync('app/examples').sort(), [
        'datasets',
        'environments',
        'evaluation',
        'projects',
        'sessions',
    ]);
    for (const name of ['environments', 'evaluation', 'sessions']) {
        const source = paths(`examples/${name}`);
        const staged = paths(`app/examples/${name}`);
        assert.deepEqual(staged.sort(), source.map((path) => `app/${path}`).sort());
        for (const path of source) {
            assert.deepEqual(readFileSync(`app/${path}`), readFileSync(path), path);
        }
    }
    assert(!existsSync('assets/application/examples'));
    assert(!existsSync('app/examples/sources'));
    assert(!existsSync('assets/application/evaluation-examples'));
    assert(!existsSync('app/assets/evaluation-examples'));
    assert(!existsSync('app/examples/projects/manual-walkthrough/sample.txt'));
    assert(!existsSync('app/examples/imports'));
});

test('third-party source ownership and the generated catalogue are explicit', () => {
    assert(!existsSync('src/components/flows/vendor/codemirror'));
    assert(existsSync('src/components/common/code-editor/runtime.ts'));
    assert(existsSync('src/recipes/packages/lyrelabs.robot-urdf/vendor/urdf-loader/LICENSE'));
    assert(!existsSync('third-party/urdf-loader'));
    assert(!existsSync('app/third-party/codemirror'));
    assert(existsSync('src/catalogue/generated/bundled.ts'));
    assert(!existsSync('src/catalogue/bundled.ts'));
    const generated = resolve(import.meta.dirname, '../../..');
    assert.equal(basename(generated), 'generated');
    assert.equal(basename(dirname(generated)), '.lyrelabs');
    const app = resolve(generated, '../..');
    const ignore = readFileSync(join(app, '.gitignore'), 'utf8');
    assert.match(ignore, /^\/?\.lyrelabs\/$/m);
    assert(!existsSync(join(app, 'app/examples')));
    assert(!existsSync(join(app, 'src/catalogue/generated')));
});

test('published source data retains the original NetworkX source bytes', async () => {
    const { createHash } = await import('node:crypto');
    assert.equal(
        createHash('sha256')
            .update(readFileSync('examples/sources/scientific/les-miserables-network-source.py'))
            .digest('hex'),
        '81fde8562b0972e8dc814eff6075d713fd0bc9347e54b22e4d74371ff4ee720e',
    );
});
