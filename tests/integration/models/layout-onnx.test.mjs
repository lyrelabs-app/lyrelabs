// tests/integration/models/layout-onnx.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    OnnxProvider,
    validateSpec,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';
import { compatibleAnalysis } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js';
import { decodeLayout } from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/layout-onnx.js';

const spec = {
    kind: 'layout',
    name: 'Layout fixture',
    width: 8,
    height: 8,
    input: 'image',
    output: 'boxes',
    resize: 'stretch',
    scale: 1 / 255,
    mean: [0, 0, 0],
    std: [1, 1, 1],
    labels: ['text', 'figure'],
    threshold: 0.5,
};
const tensor = (rows) => ({ dims: [1, rows.length, 6], data: Float32Array.from(rows.flat()) });
test('layout spec is static, typed and excluded from attention jobs', () => {
    assert.equal(validateSpec(spec), spec);
    for (const change of [
        { resize: 'letterbox' },
        { labels: [] },
        { threshold: 0 },
        { audioInput: 'pcm' },
        { historyInput: 'history' },
        { clipFrames: 3, clipFps: 3 },
    ])
        assert.throws(() => validateSpec({ ...spec, ...change }));
    assert.equal(compatibleAnalysis(spec, 'pdf', 'offline'), false);
});
test('normalized layout output keeps class, confidence and geometry; ignores low scores', () => {
    const r = decodeLayout(
        tensor([
            [0.25, 0.125, 0.75, 0.625, 0.875, 1],
            [0, 0, 0, 0, 0, 0],
        ]),
        spec,
    );
    assert.deepEqual(r, [
        {
            id: 'layout-1',
            x: 0.25,
            y: 0.125,
            w: 0.5,
            h: 0.5,
            label: 'figure',
            confidence: 0.875,
            source: 'learned-layout',
        },
    ]);
    assert.deepEqual(decodeLayout(tensor([]), spec), []);
    for (const row of [
        [0.1, 0.1, 0.2, 0.2, 1.5, 0],
        [0.3, 0.1, 0.2, 0.2, 0.9, 0],
        [0.1, 0.1, 0.2, 0.2, 0.9, 4],
        [0.1, 0.1, NaN, 0.2, 0.9, 0],
        [-0.1, 0, 0.2, 0.2, 0.9, 0],
    ])
        assert.throws(() => decodeLayout(tensor([row]), spec));
    assert.throws(() => decodeLayout({ dims: [1, 2, 6], data: new Float32Array(6) }, spec));
});
test('ONNX provider requests image tensor and returns regions, never invented fixations', async () => {
    let released = false;
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const ort = {
        Tensor,
        InferenceSession: {
            create: async () => ({
                inputNames: ['image'],
                outputNames: ['boxes'],
                run: async (feeds) => {
                    assert.deepEqual(feeds.image.dims, [1, 3, 8, 8]);
                    assert.equal(feeds.image.data[0], 1);
                    return { boxes: tensor([[0.25, 0.25, 0.75, 0.75, 0.875, 0]]) };
                },
                release: async () => {
                    released = true;
                },
            }),
        },
    };
    const provider = new OnnxProvider(ort, spec);
    await provider.load(new ArrayBuffer(8), false);
    const result = await provider.predict(new Uint8Array(8 * 8 * 4).fill(255));
    assert.equal(result.regions[0].label, 'text');
    assert.equal(result.fixation, undefined);
    assert.equal(result.map, undefined);
    await provider.dispose();
    assert.equal(released, true);
});
