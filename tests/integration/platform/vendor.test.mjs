// tests/integration/platform/vendor.test.mjs

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
    digestBuffer,
    downloadDeclarativeAsset,
    stageCachedDirectory,
} from '../../../scripts/build/asset-io.mjs';
import { bundleVendor } from '../../../scripts/build/download.mjs';

test('vendor stages PDF, ONNX and local video assets and rejects incomplete installs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lyrelabs-vendor-'));
    try {
        await assert.rejects(bundleVendor(root), /Required browser assets missing/);
        const assets = [
            'pdfjs-dist/build/pdf.mjs',
            'pdfjs-dist/build/pdf.worker.mjs',
            'pdfjs-dist/cmaps/sample.bcmap',
            'pdfjs-dist/standard_fonts/sample.ttf',
            'pdfjs-dist/LICENSE',
            'onnxruntime-web/dist/ort.webgpu.min.mjs',
            'plotly.js-strict-dist-min/plotly-strict.min.js',
            'plotly.js-strict-dist-min/LICENSE',
            '@mediapipe/tasks-vision/vision_bundle.mjs',
            '@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm',
            'leaflet/dist/leaflet.js',
            'leaflet/LICENSE',
            'openseadragon/build/openseadragon/openseadragon.min.js',
            'openseadragon/LICENSE.txt',
            'hls.js/dist/hls.min.js',
            'hls.js/LICENSE',
            'fzstd/esm/index.mjs',
            'fzstd/LICENSE',
            '@ffmpeg/core/dist/esm/ffmpeg-core.js',
            'wasm-latex-tools/LICENSE',
            'wasm-latex-tools/assets/core/webperl/webperl.js',
            'wasm-latex-tools/assets/core/perl/texcount.pl',
            'codemirror-lang-latex/LICENSE',
            'codemirror-lang-typst/LICENSE',
            'codemirror-lang-bib/LICENSE',
            'vscode-oniguruma/LICENSE.txt',
            'vscode-oniguruma/NOTICES.txt',
            'vscode-textmate/LICENSE.md',
            'wasm-latex-tools/assets/core/texfmt/tex_fmt.js',
            'wasm-latex-tools/assets/core/texfmt/tex_fmt_bg.wasm',
            'wasm-latex-tools/assets/core/texfmt/LICENSE',
            '@typstyle/typstyle-wasm-bundler/typstyle_wasm_bg.wasm',
            '@typstyle/typstyle-wasm-bundler/LICENSE',
            '@astral-sh/ruff-wasm-web/ruff_wasm_bg.wasm',
            '@astral-sh/ruff-wasm-web/LICENSE',
        ];
        for (const asset of assets) {
            const path = join(root, 'node_modules', asset);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, asset);
        }
        await assert.rejects(bundleVendor(root), /ffmpeg-core.wasm/);
        const notices = join(root, 'assets/licenses/ffmpeg');
        await mkdir(notices, { recursive: true });
        await writeFile(join(notices, 'COPYING.txt'), 'license');
        await writeFile(join(notices, 'NOTICE.txt'), 'notice');
        await writeFile(
            join(root, 'node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.wasm'),
            'decoder',
        );
        await assert.rejects(bundleVendor(root), /WASM binaries missing/);
        await writeFile(join(root, 'node_modules/onnxruntime-web/dist/runtime.wasm'), 'fixture');
        await bundleVendor(root);
        for (const [name, expected] of [
            ['codemirror-lang-latex-LICENSE', 'codemirror-lang-latex/LICENSE'],
            ['codemirror-lang-typst-LICENSE', 'codemirror-lang-typst/LICENSE'],
            ['codemirror-lang-bib-LICENSE', 'codemirror-lang-bib/LICENSE'],
            ['vscode-oniguruma-LICENSE', 'vscode-oniguruma/LICENSE.txt'],
            ['vscode-oniguruma-NOTICES', 'vscode-oniguruma/NOTICES.txt'],
            ['vscode-textmate-LICENSE', 'vscode-textmate/LICENSE.md'],
            [
                'typstyle-wasm-bundler/typstyle_wasm_bg.wasm',
                '@typstyle/typstyle-wasm-bundler/typstyle_wasm_bg.wasm',
            ],
            ['typstyle-wasm-bundler/LICENSE', '@typstyle/typstyle-wasm-bundler/LICENSE'],
            ['ruff-wasm-web/ruff_wasm_bg.wasm', '@astral-sh/ruff-wasm-web/ruff_wasm_bg.wasm'],
            ['ruff-wasm-web/LICENSE', '@astral-sh/ruff-wasm-web/LICENSE'],
            ['pdf.mjs', assets[0]],
            ['pdf.worker.mjs', assets[1]],
            ['cmaps/sample.bcmap', assets[2]],
            ['standard_fonts/sample.ttf', assets[3]],
            ['ort.webgpu.min.mjs', assets[5]],
            ['runtime.wasm', 'fixture'],
            ['plotly-strict.min.js', assets[6]],
            ['plotly-LICENSE', assets[7]],
            ['leaflet/leaflet.js', assets[10]],
            ['openseadragon/openseadragon.min.js', assets[12]],
            ['hls.min.js', assets[14]],
            ['hls-LICENSE', assets[15]],
            ['fzstd.mjs', assets[16]],
            ['fzstd-LICENSE', assets[17]],
            ['ffmpeg/ffmpeg-core.js', assets[18]],
            ['ffmpeg/ffmpeg-core.wasm', 'decoder'],
            ['webperl/webperl.js', assets[20]],
            ['perl/texcount.pl', assets[21]],
            ['texfmt/tex_fmt.js', 'wasm-latex-tools/assets/core/texfmt/tex_fmt.js'],
            ['texfmt/tex_fmt_bg.wasm', 'wasm-latex-tools/assets/core/texfmt/tex_fmt_bg.wasm'],
            ['texfmt/LICENSE', 'wasm-latex-tools/assets/core/texfmt/LICENSE'],
            ['ffmpeg/COPYING.txt', 'license'],
            ['ffmpeg/NOTICE.txt', 'notice'],
        ]) {
            assert.equal(await readFile(join(root, 'app/vendor', name), 'utf8'), expected);
        }
        await bundleVendor(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('verified runtime stages reuse identical output and recover from invalidation', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lyrelabs-stage-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const destination = join(root, 'app', 'vendor', 'provider');
    const cache = join(root, '.cache', 'provider');
    const file = join(destination, 'module.wasm');
    let builds = 0;
    const stage = async (dir) => {
        builds++;
        await writeFile(join(dir, 'module.wasm'), 'engine');
    };
    const inputs = { version: '1', endpoints: [] };
    await stageCachedDirectory(destination, cache, inputs, stage);
    await stageCachedDirectory(destination, cache, inputs, stage);
    assert.equal(builds, 1);
    await writeFile(file, 'broken');
    await stageCachedDirectory(destination, cache, inputs, stage);
    assert.equal(builds, 2);
    assert.equal(await readFile(file, 'utf8'), 'engine');
    const revised = { ...inputs, endpoints: ['/packages'] };
    await assert.rejects(
        stageCachedDirectory(destination, cache, revised, async () => {
            throw Error('Offline');
        }),
        /Offline/,
    );
    assert.equal(await readFile(file, 'utf8'), 'engine');
    await stageCachedDirectory(destination, cache, revised, stage);
    assert.equal(builds, 3);
    await rm(destination, { recursive: true });
    await stageCachedDirectory(destination, cache, revised, stage);
    assert.equal(builds, 4);
});

test('single-file assets can be staged offline after clearing the app directory', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lyrelabs-download-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const spec = {
        kind: 'file',
        id: 'sample',
        url: 'https://example.invalid/runtime.js',
        dest: 'app/vendor/runtime.js',
        checksum: digestBuffer('runtime'),
    };
    const cacheDir = join(root, '.cache');
    const dest = join(root, spec.dest);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, 'runtime');
    t.mock.method(globalThis, 'fetch', () => {
        throw Error('Unexpected download');
    });
    await assert.rejects(
        downloadDeclarativeAsset({ ...spec, algorithm: 'unknown' }, { root, cacheDir }),
        /Unsupported checksum algorithm/,
    );
    await assert.rejects(
        downloadDeclarativeAsset(
            { ...spec, dest: undefined, filename: '../escape.js' },
            { root, cacheDir, destination: dirname(dest) },
        ),
        /escapes/,
    );
    await downloadDeclarativeAsset(spec, { root, cacheDir });
    await rm(join(root, 'app'), { recursive: true });
    await downloadDeclarativeAsset(spec, { root, cacheDir });
    assert.equal(await readFile(dest, 'utf8'), 'runtime');
    await writeFile(join(cacheDir, 'runtime.js'), 'broken');
    await downloadDeclarativeAsset(spec, { root, cacheDir });
    assert.equal(await readFile(join(cacheDir, 'runtime.js'), 'utf8'), 'runtime');
    await writeFile(join(cacheDir, 'runtime.js'), 'broken');
    await rm(dest);
    await assert.rejects(downloadDeclarativeAsset(spec, { root, cacheDir }), /Unexpected download/);
});
