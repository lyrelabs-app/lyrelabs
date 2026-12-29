// tests/integration/simulation/provider-options.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    providerOptionSchema,
    providerValues,
} from '../../../app/src/execution/provider-options.js';
import {
    defaultSpec,
    OnnxProvider,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';

const spec = {
    ...defaultSpec,
    width: 8,
    height: 8,
    options: [
        {
            key: 'temperature',
            label: 'Temperature',
            type: 'number',
            min: 0.1,
            max: 2,
            default: 1,
            step: 0.1,
            binding: { kind: 'tensor', input: 'temperature', dtype: 'float32', shape: [1] },
        },
    ],
};
test('provider defaults, validation, unsupported declarations and unknown values', () => {
    assert.equal(providerValues(spec, {}, true).temperature, 1);
    assert.throws(() => providerValues(spec, { temperature: 9 }, true, true));
    assert.throws(() => providerValues(spec, { unknown: 1 }, true, true));
    assert.throws(() =>
        providerOptionSchema(
            { ...spec, options: [{ ...spec.options[0], binding: undefined }] },
            true,
        ),
    );
});
test('declared tensor option actually reaches inference', async () => {
    let last;
    const ort = {
        Tensor: class {
            constructor(t, data, dims) {
                Object.assign(this, { t, data, dims });
            }
        },
        InferenceSession: {
            create: async () => ({
                inputNames: ['input', 'temperature'],
                outputNames: ['output'],
                run: async (feeds) => {
                    last = feeds.temperature.data[0];
                    return {
                        output: {
                            dims: [1, 1, 8, 8],
                            data: Float32Array.from({ length: 64 }, (_, i) => i * last),
                        },
                    };
                },
                release: async () => {},
            }),
        },
    };
    const p = new OnnxProvider(ort, spec);
    await p.load(new ArrayBuffer(1), false);
    await p.predict(new Uint8Array(8 * 8 * 4), [], null, null, { temperature: 1.5 });
    assert.equal(last, 1.5);
});

test('shared provider configuration isolates models and roles, and exports detached preferences', async () => {
    const { ProviderConfiguration, ProviderFieldsStore } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/model-options.js'
    );
    const fields = new ProviderFieldsStore(),
        initial = { 'visual:one': { temperature: 1.2 } };
    const config = new ProviderConfiguration(initial, fields);
    initial['visual:one'].temperature = 1.8;
    let updates = 0;
    config.bind('primary', 'visual', spec, true, 'one', () => updates++);
    assert.equal(fields.snapshot('primary').values.temperature, 1.2);
    fields.commit('primary', 'temperature', 1.5);
    assert.equal(updates, 1);
    assert.equal(config.values('visual', spec, true, 'one').temperature, 1.5);
    config.bind('primary', 'visual', spec, true, 'two', () => updates++);
    assert.equal(fields.snapshot('primary').values.temperature, 1);
    assert.equal(config.values('layout', spec, true, 'one').temperature, 1);
    const saved = config.snapshot();
    saved['visual:one'].temperature = 1.9;
    assert.equal(config.values('visual', spec, true, 'one').temperature, 1.5);
});
