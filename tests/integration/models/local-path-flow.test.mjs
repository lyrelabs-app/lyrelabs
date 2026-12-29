// tests/integration/models/local-path-flow.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { StatefulFlow } from '../../../app/src/flows/stateful.js';
import { clearBitmapCache } from '../../../app/src/media/shared-bitmap.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';

const sample = (value = 'original') => ({
    name: 'sample.png',
    mime: 'image/png',
    blob: new Blob([value], { type: 'image/png' }),
});
const spec = {
    name: 'Test scanpath',
    kind: 'scanpath',
    width: 8,
    height: 8,
    input: 'input',
    output: 'output',
    scale: 1,
    mean: [0, 0, 0],
    std: [1, 1, 1],
};
const graphHash = '1'.repeat(64);
const path = { dtype: 'float32', shape: [1, 3, 2], data: [0.1, 0.2, 0.4, 0.5, 0.8, 0.9] };
function runtime() {
    let calls = 0,
        hash = graphHash,
        backend = 'wasm';
    const models = {
        async bindingIdentity() {
            return { graphs: [{ slot: 'model', hash }], services: [] };
        },
        async browser(slot, tensors, mode) {
            calls++;
            assert.equal(slot, 'model');
            assert.equal(mode, 'wasm');
            assert.deepEqual(tensors.input.shape, [1, 3, 8, 8]);
            return { sha256: hash, backend, tensors: { output: path } };
        },
        async chelys() {
            throw Error('Unexpected service');
        },
    };
    return {
        models,
        get calls() {
            return calls;
        },
        setHash(next) {
            hash = next;
        },
        setBackend(next) {
            backend = next;
        },
    };
}
function workflow() {
    const flow = structuredClone(
        builtinWorkflow('remote-visual').flows.find((f) => f.id === 'local-visual-path-step'),
    );
    assert.ok(flow, 'Registered local ONNX path workflow');
    flow.nodes.find((n) => n.id === 'step').settings = {
        spec: JSON.stringify(spec),
        options: '{}',
        slot: 'model',
        backend: 'wasm',
        feedback: 'path-state',
    };
    return flow;
}
async function withCanvas(fn) {
    const bitmap = globalThis.createImageBitmap,
        canvas = globalThis.OffscreenCanvas;
    let closed = 0;
    globalThis.createImageBitmap = async () => ({
        width: 8,
        height: 8,
        close() {
            closed++;
        },
    });
    globalThis.OffscreenCanvas = class {
        constructor(w, h) {
            this.width = w;
            this.height = h;
        }
        getContext() {
            return {
                fillRect() {},
                drawImage() {},
                getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4) }),
            };
        }
    };
    try {
        await fn(() => closed);
    } finally {
        globalThis.createImageBitmap = bitmap;
        globalThis.OffscreenCanvas = canvas;
    }
}
async function step(runtime, models, source) {
    const result = await runtime.prepare(
        { inputs: { sample: { type: 'asset', value: source } }, models },
        new AbortController().signal,
    );
    const output = result.run.outputs.get('step');
    result.commit();
    return output;
}
test('local ONNX scanpath runs once, reuses committed points, then predicts a new sequence', async () =>
    withCanvas(async (closed) => {
        const registry = createNodeRegistry(),
            flow = workflow();
        const runtimeState = runtime(),
            runner = new StatefulFlow(flow, registry),
            source = sample();
        try {
            const first = await step(runner, runtimeState.models, source);
            assert.ok(
                Math.abs(first.prediction.value.fixation.x - 0.1) < 1e-6 &&
                    Math.abs(first.prediction.value.fixation.y - 0.2) < 1e-6,
            );
            assert.equal(first.prediction.value.model.sha256, graphHash);
            assert.equal(runtimeState.calls, 1);
            const second = await step(runner, runtimeState.models, source);
            assert.ok(
                Math.abs(second.prediction.value.fixation.x - 0.4) < 1e-6 &&
                    Math.abs(second.prediction.value.fixation.y - 0.5) < 1e-6,
            );
            assert.equal(runtimeState.calls, 1);
            const last = await step(runner, runtimeState.models, source);
            assert.ok(Math.abs(last.prediction.value.fixation.x - 0.8) < 1e-6);
            assert.equal(last.decision.value, 1);
            await step(runner, runtimeState.models, source);
            assert.equal(runtimeState.calls, 2);
            await clearBitmapCache();
            assert.equal(closed(), 1);
        } finally {
            runner.dispose();
        }
    }));
test('local sequence invalidates source or ONNX binding changes and validates graph provenance', async () =>
    withCanvas(async () => {
        const registry = createNodeRegistry(),
            runner = new StatefulFlow(workflow(), registry),
            r = runtime();
        try {
            await step(runner, r.models, sample('a'));
            assert.equal(r.calls, 1);
            await step(runner, r.models, sample('b'));
            assert.equal(r.calls, 2);
            r.setHash('2'.repeat(64));
            const next = await step(runner, r.models, sample('b'));
            assert.equal(r.calls, 3);
            assert.equal(next.prediction.value.model.sha256, '2'.repeat(64));
            const without = {
                ...r.models,
                bindingIdentity: async () => ({ graphs: [], services: [] }),
            };
            await assert.rejects(step(runner, without, sample('b')), /Missing bound ONNX graph/);
            const wrong = {
                ...r.models,
                browser: async () => ({
                    sha256: '0'.repeat(64),
                    backend: 'wasm',
                    tensors: { output: path },
                }),
            };
            await assert.rejects(step(runner, wrong, sample('c')), /changed during prediction/);
        } finally {
            runner.dispose();
        }
    }));
test('local sequence cannot commit cancelled results, and reset starts a fresh prediction', async () =>
    withCanvas(async () => {
        const registry = createNodeRegistry(),
            runner = new StatefulFlow(workflow(), registry),
            r = runtime(),
            source = sample();
        try {
            const pending = await runner.prepare(
                { inputs: { sample: { type: 'asset', value: source } }, models: r.models },
                new AbortController().signal,
            );
            assert.equal(r.calls, 1);
            pending.discard();
            const first = await step(runner, r.models, source);
            assert.ok(Math.abs(first.prediction.value.fixation.x - 0.1) < 1e-6);
            assert.equal(r.calls, 2);
            runner.reset();
            assert.ok(
                Math.abs((await step(runner, r.models, source)).prediction.value.fixation.x - 0.1) <
                    1e-6,
            );
            assert.equal(r.calls, 3);
        } finally {
            runner.dispose();
        }
    }));
