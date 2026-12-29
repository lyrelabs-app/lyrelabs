// tests/integration/viewers/parameter-configuration.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_STATE_PARAMETERS, validateGeometry } from '../../../app/src/annotations/document.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import {
    configuredParameters,
    parseParameterDefaults,
} from '../../../app/src/flows/parameter-mapping.js';
import { parameterAssetPreview } from '../../../app/src/flows/parameter-targets.js';
import { requiredInputIds } from '../../../app/src/flows/registry.js';
import { gnmPoseFields } from '../../../app/src/recipes/packages/lyrelabs.gnm/parameters.js';
import { mhrParameterFields } from '../../../app/src/recipes/packages/lyrelabs.mhr/parameters.js';
import { viewportRegistry } from '../../../app/src/viewers/viewport.js';
import { GnmSemanticSampler } from '../../../src/recipes/packages/lyrelabs.gnm/semantic.mjs';

const registry = createNodeRegistry();
const block = registry.get('control.model-state', 1);
const asset = { name: 'head.gnm.json', mime: 'application/json', blob: new Blob(['{}']) };

test('configured state supports manual-only values and explicit input precedence', async () => {
    const settings = {
        ...block.defaults,
        schema: 'gnm.parameters@1',
        'parameter-defaults': '{"identity.0":0.5,"head.x":0}',
    };
    assert(block.validateSettings(settings));
    assert.deepEqual([...requiredInputIds(block, settings)], ['asset']);
    assert(requiredInputIds(block, block.defaults).has('parameters'));
    const inputs = {
        asset: { type: 'asset', value: asset },
        parameters: { type: 'json.object', value: { 'identity.0': 2, 'head.y': 1 } },
    };
    const execute = async (settings, input = inputs) => {
        const out = await block.execute(input, settings, new AbortController().signal);
        const geometry = out.state.value.annotations[0].geometry;
        validateGeometry(geometry);
        assert.match(out.state.value.sourceHash, /^[a-f0-9]{64}$/);
        return { ...geometry.values };
    };
    assert.deepEqual(await execute(settings), { 'identity.0': 0.5, 'head.x': 0, 'head.y': 1 });
    assert.deepEqual(await execute({ ...settings, 'parameter-priority': 'input' }), {
        'identity.0': 2,
        'head.x': 0,
        'head.y': 1,
    });
    assert.deepEqual(await execute(settings, { asset: inputs.asset }), {
        'identity.0': 0.5,
        'head.x': 0,
    });
    assert.deepEqual(await execute({ schema: settings.schema }), inputs.parameters.value);
});

test('large PCA configurations remain bounded and reject invalid values', () => {
    const values = Object.fromEntries(
        Array.from({ length: MAX_STATE_PARAMETERS }, (_, i) => [`identity.${i}`, 0]),
    );
    assert.equal(
        Object.keys(parseParameterDefaults(JSON.stringify(values))).length,
        MAX_STATE_PARAMETERS,
    );
    validateGeometry({ type: 'state', schema: 'gnm.parameters@1', values });
    assert.throws(() => parseParameterDefaults(JSON.stringify({ ...values, excess: 0 })));
    for (const invalid of [
        '[]',
        'null',
        '{"__proto__":1}',
        '{" ":1}',
        '{"x":"1"}',
        '{"x":1e500}',
    ]) {
        assert.throws(() => parseParameterDefaults(invalid));
    }
    assert.deepEqual({ ...configuredParameters({}, { a: 1 }) }, { a: 1 });
});

test('configuration schemas are registered and MHR fields use real parameter limits', () => {
    for (const [id, schema] of [
        ['human.gnm', 'gnm.parameters@1'],
        ['human.mhr', 'mhr.parameters@1'],
        ['robot.urdf', 'robot.urdf.pose@1'],
    ]) {
        assert.equal(viewportRegistry.get({ id, version: 1 }).configurationSchema, schema);
    }
    const fields = mhrParameterFields(Array.from({ length: 204 }, () => [-1, 2]));
    assert.equal(fields.length, 204);
    assert.equal(fields[135].group, 'Pose');
    assert.equal(fields[136].group, 'Skeletal proportions');
    assert.equal(fields[203].upper, 2);
    const face = gnmPoseFields();
    assert.equal(new Set(face.map((field) => field.key)).size, face.length);
    assert(face.some((field) => field.key === 'eye.left.blink' && field.upper === 1));
});

test('GNM identity uses deterministic normalized model-defined conditions', () => {
    const sampler = new GnmSemanticSampler(
        {
            expression: {
                labels: ['smile'],
                latentDim: 1,
                layers: [{ inputDim: 2, outputDim: 1, weights: 'ew', bias: 'eb' }],
            },
            identity: {
                genders: ['a', 'b'],
                ethnicities: ['c', 'd'],
                latentDim: 1,
                layers: [{ inputDim: 5, outputDim: 1, weights: 'iw', bias: 'ib' }],
            },
        },
        {
            ew: new Float32Array([0, 2]),
            eb: new Float32Array([0]),
            iw: new Float32Array([0, 2, 4, 10, 20]),
            ib: new Float32Array([1]),
        },
    );
    assert.equal(sampler.identity({}), undefined);
    assert.deepEqual([...sampler.identity({ 'gender.0': 1, 'ethnicity.1': 4 })], [23]);
    assert.deepEqual([...sampler.identity({ 'gender.1': 1 })], [20]);
    assert.deepEqual([...sampler.expression(0)], [2]);
});

test('inspector source discovery uses the connected asset hint, not unrelated resources', () => {
    const flow = {
        nodes: [
            {
                id: 'asset',
                type: 'input.bound-asset',
                version: 1,
                settings: { slot: 'head', format: 'any', 'asset-name': asset.name },
            },
            { id: 'state', type: block.id, version: 1, settings: block.defaults },
        ],
        edges: [{ from: 'asset', out: 'asset', to: 'state', in: 'asset' }],
    };
    assert.equal(parameterAssetPreview(flow, registry, 'state', 'asset', asset), asset);
    assert.equal(
        parameterAssetPreview(flow, registry, 'state', 'asset', {
            ...asset,
            name: 'other.gnm.json',
        }),
        undefined,
    );
});
