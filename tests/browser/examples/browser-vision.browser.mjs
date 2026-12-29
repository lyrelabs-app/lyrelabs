// tests/browser/examples/browser-vision.browser.mjs
import { readFile } from 'node:fs/promises';

import { runBrowserPage } from '../../helpers/browser-page.mjs';

const vendor = '/vendor/simulation/';
const assets = [
    '/vendor/task-typescript-compiler.mjs',
    '/vendor/task-typescript-libraries.json',
    '/vendor/task-javascript-parser.mjs',
];
for (const name of ['opencv', 'transformers-asr', 'python-pyodide']) {
    const path = vendor + name + '/runtime-assets.json';
    const meta = JSON.parse(await readFile(new URL('../../../app' + path, import.meta.url)));
    if (name !== 'python-pyodide') assets.push(vendor + name + '/task-types.json');
    assets.push(path, ...Object.keys(meta.files).map((file) => vendor + name + '/' + file));
}

async function exercise() {
    const { createToolchainRegistry } = await import('/src/execution/tasks/catalogue.js');
    const { executeTask } = await import('/src/execution/tasks/execute.js');
    const { snapshotProjectFiles, editProjectFiles } = await import(
        '/src/projects/project-files.js'
    );
    const { planPackageEnvironment } = await import('/src/execution/tasks/package-management.js');
    const { DataRegistry } = await import('/src/data/registry.js');
    const { binaryArtifact } = await import('/src/data/binary-artifact.js');
    const { createNodeRegistry } = await import('/src/flows/catalogue.js');
    const { packFiles, readArchive } = await import('/src/projects/archive.js');
    const registry = createToolchainRegistry(),
        data = new DataRegistry();
    data.register(binaryArtifact);
    const signal = new AbortController().signal;
    const check = (ok, msg) => {
        if (!ok) throw Error(msg);
    };
    // A two-element ONNX Identity graph exercises local model loading without a network download.
    const inference = `
import { Tensor, env, AutoModel } from '@huggingface/transformers';
const bytes = Uint8Array.from(
    atob(
        'CAg6cgooCglpbnB1dF9pZHMSEWxhc3RfaGlkZGVuX3N0YXRlIghJZGVudGl0eRIEdGVzdFobCglpbnB1dF9pZHMSDgoMCAESCAoCCAEKAggCYiMKEWxhc3RfaGlkZGVuX3N0YXRlEg4KDAgBEggKAggBCgIIAkICEA0=',
    ),
    (c) => c.charCodeAt(0),
);
Object.assign(env, {
    allowLocalModels: true,
    localModelPath: 'https://lyrelabs.invalid/model-cache/',
    useCustomCache: true,
    customCache: {
        async put() {},
        async match(key) {
            if (key.endsWith('/config.json'))
                return new Response(JSON.stringify({ model_type: 'bert' }));
            if (key.endsWith('model.onnx'))
                return new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } });
        },
    },
});
const model = await AutoModel.from_pretrained('local/test', {
    device: 'wasm',
    dtype: 'fp32',
    local_files_only: true,
});
const t = new Tensor('float32', new Float32Array([5, 7]), [1, 2]);
const out = await model({ input_ids: t });
if (out.last_hidden_state.data[1] !== 7 || env.allowRemoteModels)
    throw Error('unexpected inference result');
await model.dispose();
`;
    const python = `
import cv2, numpy as np
a = np.zeros((64, 64), np.uint8)
a[16:48, 16:48] = 255
cv2.imshow("Edges", cv2.Canny(a, 50, 100))
display(a)
`;
    const javascript = `
import cv from 'opencv.js';
const a = cv.Mat.zeros(64, 64, cv.CV_8UC1);
cv.rectangle(a, new cv.Point(16, 16), new cv.Point(48, 48), new cv.Scalar(255), -1);
const edges = new cv.Mat();
cv.Canny(a, edges, 50, 100);
cv.imshow('Edges', edges);
cv.imshow('Original', a);
edges.delete();
a.delete();
`;
    for (const test of ['flow', 'javascript', 'typescript', 'transformers', 'python']) {
        if (test === 'flow') {
            const def = createNodeRegistry().get('media.opencv', 1);
            const canvas = new OffscreenCanvas(64, 64);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, 64, 64);
            ctx.fillStyle = 'black';
            ctx.fillRect(10, 10, 30, 30);
            const img = await canvas.convertToBlob();
            const batch = await packFiles([
                ['a.png', img],
                ['b/b.png', img],
            ]);
            for (const { value: operation } of def.settingControls.operation.choices) {
                const s = { ...def.defaults, operation };
                check(def.validateSettings(s), operation);
                const asset =
                    operation === 'canny'
                        ? { name: 'images.zip', mime: batch.type, blob: batch }
                        : { name: 'image.png', mime: 'image/png', blob: img };
                const result = await def.execute({ asset: { value: asset } }, s, signal, {});
                let blob = result.asset.value.blob;
                if (asset.blob === batch) {
                    const files = await readArchive(blob);
                    check(
                        files.size === 2 && files.has('a.png') && files.has('b/b.png'),
                        'Missing outputs',
                    );
                    blob = [...files.values()][0];
                }
                const output = await createImageBitmap(blob);
                check(output.width === 64 && output.height === 64, operation);
                ctx.drawImage(output, 0, 0);
                output.close();
                if (operation === 'canny') {
                    const pixels = ctx.getImageData(0, 0, 64, 64).data;
                    const edges = pixels.filter((p, i) => i % 4 === 0 && p > 128).length;
                    check(edges > 80 && edges < 155, 'Unexpected edges ' + edges);
                }
            }
            const single = { value: { name: 'image.png', mime: img.type, blob: img } };
            async function apply(method, params) {
                const s = {
                    ...def.defaults,
                    operation: 'api',
                    method,
                    parameters: JSON.stringify(params),
                };
                const result = await def.execute({ asset: single, other: single }, s, signal, {});
                return result.asset.value.blob;
            }
            const count = await apply('countNonZero', { src: '$gray' });
            check((await count.text()) === '3196', 'Unexpected pixel count');
            const flipped = await apply('Mat.t', {
                self: { call: 'resize', args: { src: '$image', dsize: [32, 16] } },
            });
            const small = await createImageBitmap(flipped);
            check(small.width === 16 && small.height === 32, 'Nested resize and transpose');
            small.close();
            const delta = await apply('countNonZero', {
                src: { call: 'absdiff', args: { src1: '$gray', src2: '$gray' } },
            });
            check((await delta.text()) === '0', 'Image comparison');
            const diff = await createImageBitmap(
                await apply('absdiff', { src1: '$image', src2: '$other' }),
            );
            ctx.clearRect(0, 0, 64, 64);
            ctx.drawImage(diff, 0, 0);
            diff.close();
            check(
                ctx.getImageData(0, 0, 64, 64).data.every((p) => !p),
                'Second input',
            );
        } else {
            const id = test === 'transformers' ? 'javascript' : test;
            const entrypoint = 'main.' + { javascript: 'js', typescript: 'ts', python: 'py' }[id];
            const toolchain = { id, version: 1 };
            const code =
                test === 'transformers' ? inference : id === 'python' ? python : javascript;
            const draft = await snapshotProjectFiles({
                directories: [],
                files: new Map([[entrypoint, new Blob([code])]]),
            });
            const pkg =
                test === 'transformers'
                    ? '@huggingface/transformers'
                    : id === 'python'
                      ? 'opencv-python'
                      : 'opencv.js';
            const plan = await planPackageEnvironment(
                registry,
                toolchain,
                'browser',
                draft,
                [pkg],
                signal,
                async () => true,
            );
            const snapshot = await editProjectFiles(draft, [plan.edit]);
            const run = (snapshot) =>
                executeTask(
                    {
                        source: {
                            project: 'ordinary',
                            revision: snapshot.revision,
                            task: 'run-file',
                            script: { entrypoint, toolchain },
                        },
                        target: { kind: 'browser' },
                        inputs: {},
                        settings: {},
                    },
                    snapshot,
                    registry,
                    data,
                    signal,
                    async () => true,
                    { started: async () => {}, report: () => true },
                );
            const result = await run(snapshot);
            if (test === 'typescript') {
                const invalid = await snapshotProjectFiles({
                    directories: [],
                    files: new Map([
                        [entrypoint, new Blob([code.replace('50, 100', '"low", 100')])],
                    ]),
                });
                let diagnostic = '';
                try {
                    await run(await editProjectFiles(invalid, [plan.edit]));
                } catch (error) {
                    diagnostic = String(error);
                }
                check(
                    diagnostic.includes('TS2345'),
                    'Expected an OpenCV argument type diagnostic, got ' + diagnostic,
                );
            }
            if (test !== 'transformers') {
                check(Object.keys(result.outputs).length === 2, 'Expected two displays');
                for (const { value } of Object.values(result.outputs)) {
                    check(value.mime === 'image/png', 'PNG');
                    const image = await createImageBitmap(value.blob);
                    check(image.width === 64, 'Display dimensions');
                    image.close();
                }
            }
        }
    }
}

await runBrowserPage(
    `<!doctype html><script type="module">
const post=body=>fetch('/result',{method:'POST',body});
try {
    await (${exercise.toString()})();
    await post('OK');
} catch(error) {
    await post(String(error)+' '+error.stack);
}
</script>`,
    { assets, timeout: 120000 },
);
