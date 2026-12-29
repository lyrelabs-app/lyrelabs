// tests/integration/models/analysis-job.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultSpec } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';
import { prepareModel } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-library.js';
import { prepareAnalysisJob } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis-job.js';

function configuration(overrides = {}) {
    return {
        key: 'baseline',
        kind: 'image',
        runId: 'run',
        policy: 'live-observer',
        backend: 'wasm',
        failedGPU: new Set(),
        sessionModel: null,
        server: null,
        readModel: async () => undefined,
        modelOptions: () => ({}),
        ...overrides,
    };
}

test('observer jobs own independent state and pass options through to inference', async () => {
    const calls = [];
    const createEngine = () => ({
        backend: 'CPU',
        predict: async (...args) => {
            calls.push(args);
            return { fixation: { x: 0.2, y: 0.3 } };
        },
        dispose() {},
        reset() {},
    });
    const a = await prepareAnalysisJob(
        configuration({ createEngine, modelOptions: () => ({ strength: 2 }) }),
    );
    const b = await prepareAnalysisJob(configuration({ createEngine }));
    assert.notEqual(a.engine, b.engine);
    assert.notEqual(a.run.history, b.run.history);
    await a.infer({}, []);
    assert.deepEqual(calls[0][4], { strength: 2 });
    assert.deepEqual(a.run.descriptor.options, { strength: 2 });
});

test('observer factory rejects incompatible providers before allocating a worker', async () => {
    let allocated = false;
    const { entry } = await prepareModel(new Blob(['graph']), defaultSpec);
    entry.spec.kind = 'layout';
    await assert.rejects(
        prepareAnalysisJob(
            configuration({
                key: entry.id,
                readModel: async () => entry,
                createEngine: () => {
                    allocated = true;
                },
            }),
        ),
        /Unsupported observer inputs/,
    );
    assert.equal(allocated, false);
});

test('observer factory disposes a worker when model loading fails', async () => {
    const { entry } = await prepareModel(new Blob(['graph']), defaultSpec);
    let disposed = false;
    await assert.rejects(
        prepareAnalysisJob(
            configuration({
                key: entry.id,
                readModel: async () => entry,
                createEngine: () => ({
                    load: async () => {
                        throw Error('load failed');
                    },
                    dispose: () => {
                        disposed = true;
                    },
                }),
            }),
        ),
        /load failed/,
    );
    assert.equal(disposed, true);
});

test('server observer preserves checksum, options and backend', async () => {
    const calls = [];
    const server = {
        info: { model: { ...defaultSpec, checksum: 'model-digest', backend: 'CPU' } },
        predict: async (...args) => {
            calls.push(args);
            return { fixation: { x: 0.3, y: 0.4 } };
        },
    };
    const job = await prepareAnalysisJob(
        configuration({
            key: 'server',
            server,
            policy: 'offline-recorded-stimulus',
            modelOptions: () => ({ value: 3 }),
        }),
    );
    assert.equal(job.run.descriptor.checksum, 'model-digest');
    assert.equal(job.backend(), 'CPU');
    await job.infer({}, []);
    assert.deepEqual(calls[0][4], { value: 3 });
    const signal = calls[0][5];
    assert.equal(signal.aborted, false);
    job.dispose();
    assert.equal(signal.aborted, true);
});
