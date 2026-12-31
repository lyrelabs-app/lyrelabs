// tests/integration/platform/shared-core.test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { sharedCorePlugin } from '../../../scripts/build/shared-core.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
function resolver(project) {
    let onResolve;
    sharedCorePlugin(project).setup({
        initialOptions: {},
        onLoad() {},
        onResolve(options, callback) {
            onResolve = (args) => (options.filter.test(args.path) ? callback(args) : undefined);
        },
    });
    return onResolve;
}

test('UI-only viewer actions and Chelys compatibility imports stay bundled while core singletons remain external', () => {
    const resolveImport = resolver(root);
    const from = resolve(root, 'src/components/samples');
    assert.equal(
        resolveImport({ resolveDir: from, path: '../viewer/viewer-actions.js' }),
        undefined,
    );
    assert.equal(
        resolveImport({ resolveDir: from, path: '../../compat/chelys-client.js' }),
        undefined,
    );
    assert.deepEqual(resolveImport({ resolveDir: from, path: '../../flows/sample.js' }), {
        path: './flows/sample.js',
        external: true,
    });
    assert.deepEqual(resolveImport({ resolveDir: from, path: '../../annotations/document.js' }), {
        path: './annotations/document.js',
        external: true,
    });
    assert.deepEqual(resolveImport({ resolveDir: from, path: '../../streaming/playback.js' }), {
        path: './streaming/playback.js',
        external: true,
    });
});

test('missing compiled core modules fail the build instead of becoming a browser 404', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lyrelabs-bundle-'));
    try {
        await mkdir(join(dir, 'src/core'), { recursive: true });
        await writeFile(join(dir, 'src/core/state.ts'), 'export const state = {};');
        const resolveImport = resolver(dir);
        const args = { resolveDir: join(dir, 'src'), path: './core/state.js' };
        assert.throws(
            () => resolveImport(args),
            /Missing compiled shared module app\/src\/core\/state\.js/,
        );
        await mkdir(join(dir, 'app/src/core'), { recursive: true });
        await writeFile(join(dir, 'app/src/core/state.js'), 'export const state = {};');
        assert.deepEqual(resolveImport(args), { path: './core/state.js', external: true });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('real esbuild bundles UI helpers and preserves the compiled core import', async (t) => {
    let build;
    try {
        ({ build } = await import('esbuild'));
    } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
        t.skip('esbuild package is unavailable');
        return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'lyrelabs-bundle-'));
    try {
        for (const [path, content] of Object.entries({
            'src/main.tsx': 'export { action } from "./components/viewer/viewer-actions.js";',
            'src/components/viewer/viewer-actions.ts':
                'import { state } from "../../core/state.js"; export const action = () => state;',
            'src/core/state.ts': 'export const state = {};',
            'app/src/core/state.js': 'export const state = {};',
        })) {
            const file = join(dir, path);
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, content);
        }
        const result = await build({
            absWorkingDir: dir,
            entryPoints: ['src/main.tsx'],
            outfile: 'app/src/main.js',
            bundle: true,
            format: 'esm',
            platform: 'browser',
            write: false,
            metafile: true,
            plugins: [sharedCorePlugin(dir)],
        });
        const output = result.metafile.outputs['app/src/main.js'];
        assert.ok(output.inputs['src/components/viewer/viewer-actions.ts']);
        assert.deepEqual(
            output.imports.map(({ path, external }) => ({ path, external })),
            [{ path: './core/state.js', external: true }],
        );
        assert.doesNotMatch(result.outputFiles[0].text, /from\s+['"][^'"]*viewer-actions\.js/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
