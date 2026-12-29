// tests/integration/workspace/artifact-contracts.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    decodeAnnotationOutput,
    isAnnotationOutput,
} from '../../../app/src/annotations/model-output.js';
import { bundledArtifactDefinitions } from '../../../app/src/catalogue/generated/bundled-artifacts.js';
import {
    createDataRegistry,
    createPresentationRegistry,
    installedDataRegistry,
} from '../../../app/src/data/catalogue.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { NodeRegistry } from '../../../app/src/flows/registry.js';
import { canStoreArtifact } from '../../../app/src/results/layers.js';
import { validateObservation } from '../../../app/src/streaming/runtime.js';
import { createViewerRegistry } from '../../../app/src/viewers/catalogue.js';
import { predictionLayers } from '../../../app/src/viewers/predictions.js';
import { ViewerRegistry } from '../../../app/src/viewers/registry.js';

const signal = () => new AbortController().signal;
const hash = 'a'.repeat(64);
const custom = {
    id: 'chemistry.measurement',
    name: 'Chemical measurement',
    persistence: 'json',
    preview: true,
    validate: (v) => !!v && typeof v === 'object' && Number.isFinite(v.molPerL) && v.molPerL >= 0,
};
const contribution = { recipeId: 'test.chemistry', declared: [custom.id], definitions: [custom] };

test('all artifact registrations match recipe declarations, separately from executable nodes', () => {
    const data = installedDataRegistry(),
        nodes = createNodeRegistry();
    const ids = bundledArtifactDefinitions.flatMap((c) => c.declared);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(
        data
            .list()
            .map((t) => t.id)
            .sort(),
        ids.sort(),
    );
    assert.deepEqual(
        nodes.data
            .list()
            .map((t) => t.id)
            .sort(),
        ids,
    );
    for (const type of data.list()) assert(['json', 'transient'].includes(type.persistence));
    assert.throws(
        () => createDataRegistry([{ ...contribution, declared: ['wrong'] }]),
        /Manifest and implementation differ/,
    );
    assert.throws(
        () => createDataRegistry([contribution, { ...contribution, recipeId: 'test.duplicate' }]),
        /duplicate/,
    );
});

test('a new scientific type can drive typed Flow execution, a reader, persistence and presentation lookup with no domain switch', async () => {
    const data = createDataRegistry([...bundledArtifactDefinitions, contribution]);
    const nodes = new NodeRegistry(data);
    nodes.register({
        id: 'measure',
        version: 1,
        name: 'Measure concentration',
        category: 'Science',
        inputs: [],
        outputs: [{ id: 'measurement', type: custom.id }],
        defaults: {},
        validateSettings: () => true,
        execute: () => ({ measurement: { type: custom.id, value: { molPerL: 0.5 } } }),
    });
    const flow = {
        schemaVersion: 1,
        id: 'chemical',
        name: 'Chemistry',
        nodes: [{ id: 'm', type: 'measure', version: 1, x: 0, y: 0, settings: {} }],
        edges: [],
    };
    const run = await executeFlow(flow, nodes, signal());
    const a = run.outputs.get('m').measurement;
    assert(canStoreArtifact(a, data));
    assert(!canStoreArtifact({ type: custom.id, value: { molPerL: -1 } }, data));
    const readers = new ViewerRegistry(data);
    const reader = {
        id: 'chemistry',
        name: 'Chemistry',
        outputType: custom.id,
        preferredTemplates: ['chemistry'],
        matches: () => true,
        read: async () => a,
    };
    readers.register(reader);
    const sample = {
        name: 'experiment.txt',
        mime: 'text/plain',
        blob: new Blob(['concentration']),
    };
    assert.deepEqual(await readers.forSample(sample)[0].read(sample, signal()), a);
    assert.equal(readers.preferred('chemistry', ['tabular', 'chemistry']), 'chemistry');
    const presentation = { type: custom.id, render: (value) => String(value.molPerL) };
    const registry = createPresentationRegistry(
        [{ recipeId: 'test.chemistry', declared: [custom.id], definitions: [presentation] }],
        data,
    );
    assert.equal(registry.get(custom.id).render(a.value), '0.5');
    assert.throws(
        () =>
            createPresentationRegistry(
                [
                    {
                        recipeId: 'bad',
                        declared: ['bad'],
                        definitions: [{ ...presentation, type: 'bad' }],
                    },
                ],
                data,
            ),
        /Unknown data type/,
    );
    assert.throws(
        () =>
            createPresentationRegistry(
                [{ recipeId: 'bad', declared: [], definitions: [presentation] }],
                data,
            ),
        /Manifest/,
    );
    assert.throws(
        () =>
            createPresentationRegistry(
                [
                    { recipeId: 'a', declared: [custom.id], definitions: [presentation] },
                    { recipeId: 'b', declared: [custom.id], definitions: [presentation] },
                ],
                data,
            ),
        /Duplicate artifact presentation/,
    );
});

test('reader output identity, value and cancellation are checked by the shared contract', async () => {
    const readers = new ViewerRegistry();
    const source = { name: 'data.csv', mime: 'text/csv', blob: new Blob(['x\n1']) };
    readers.register({
        id: 'wrongtype',
        name: 'Wrong type',
        outputType: 'number',
        matches: () => true,
        read: async () => ({ type: 'text', value: '1' }),
    });
    readers.register({
        id: 'wrongvalue',
        name: 'Wrong value',
        outputType: 'number',
        matches: () => true,
        read: async () => ({ type: 'number', value: Infinity }),
    });
    const [a, b] = readers.list();
    await assert.rejects(a.read(source, signal()), /Invalid artifact/);
    await assert.rejects(b.read(source, signal()), /Invalid artifact/);
    const table = createViewerRegistry()
        .list()
        .find((r) => r.id === 'tabular');
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(table.read(source, abort.signal), /abort/i);
    assert.throws(
        () =>
            readers.register({
                id: 'unknown',
                name: 'Unknown',
                outputType: 'unknown',
                matches: () => true,
                read: async () => ({ type: 'unknown', value: 1 }),
            }),
        /Unknown data type/,
    );
});

test('retention requires a registered valid JSON type', () => {
    const legacy = { type: 'old.instrument', value: { reading: 3 } };
    assert(!canStoreArtifact(legacy));
    assert(!canStoreArtifact({ type: 'old.instrument', value: { reading: Infinity } }));
    assert(!canStoreArtifact({ type: 'asset', value: { name: 'x' } }));
    assert(
        !canStoreArtifact({
            type: 'viewer.annotations',
            value: {
                sourceHash: hash,
                annotations: [{ geometry: { type: 'point', points: [[2, 0]] }, label: 'invalid' }],
            },
        }),
    );
    const row = {
        processorId: 'legacy',
        sourceId: 'camera',
        sequence: 0,
        timeMs: 0,
        sourceHash: hash,
        sourceMime: 'image/jpeg',
        format: 'image',
        runId: 'run',
        output: 'value',
        artifact: legacy,
    };
    assert.throws(() => validateObservation(row), /Invalid acquisition artifact/);
    assert.throws(
        () => validateObservation({ ...row, artifact: { type: 'number', value: 'invalid' } }),
        /Invalid acquisition artifact/,
    );
});

test('annotation decoding and artifact binding use recipe-owned contracts, and scalar outputs can preview in a source viewer', () => {
    const artifact = {
        type: 'vision.detections',
        value: {
            sourceHash: hash,
            detections: [{ box: [0.1, 0.1, 0.5, 0.5], score: 0.8, classId: 1 }],
        },
    };
    const data = installedDataRegistry();
    assert(isAnnotationOutput(artifact));
    assert.equal(decodeAnnotationOutput(artifact, hash, 'run')[0].assetHash, hash);
    assert.throws(
        () => data.assertSource(artifact, { hash: 'b'.repeat(64), mime: 'image/png' }),
        /different image/,
    );
    assert.throws(
        () => data.assertSource(artifact, { hash, mime: 'text/plain' }),
        /different image/,
    );
    const sample = { name: 'data.csv', mime: 'text/csv', blob: new Blob(['x']) };
    const document = {
        nodes: [
            { id: 'source', type: 'input.sample' },
            { id: 'measure', type: 'measure' },
        ],
        edges: [{ from: 'source', out: 'asset', to: 'measure', in: 'asset' }],
    };
    const number = { type: 'number', value: 42 };
    const run = {
        id: 'run',
        document,
        outputs: new Map([
            ['source', { asset: { type: 'asset', value: sample } }],
            ['measure', { number }],
        ]),
    };
    assert.deepEqual(
        predictionLayers(run, 'Measure', sample, hash).map((l) => l.artifact),
        [number],
    );
});

test('selected frame and playback reuse source-bound data projection, including non-annotation measurements', async () => {
    const { framePredictionLayers } = await import('../../../app/src/viewers/predictions.js');
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const data = createDataRegistry([...bundledArtifactDefinitions, contribution]);
    const source = { name: 'experiment.webm', mime: 'video/webm', blob: new Blob(['source']) };
    const input = { name: 'frame.png', mime: 'image/png', blob: new Blob(['frame']) };
    const frame = {
        source,
        input,
        sourceHash: await hashBlob(source.blob),
        frameHash: await hashBlob(input.blob),
        timeMs: 750,
        width: 10,
        height: 20,
    };
    const document = {
        nodes: [
            { id: 'source', type: 'input.sample' },
            { id: 'measure', type: 'measure' },
        ],
        edges: [{ from: 'source', out: 'asset', to: 'measure', in: 'asset' }],
    };
    const artifact = { type: custom.id, value: { molPerL: 0.5 } };
    const run = {
        id: 'run',
        document,
        outputs: new Map([
            ['source', { asset: { type: 'asset', value: input } }],
            ['measure', { measurement: artifact }],
        ]),
    };
    const layers = await framePredictionLayers(run, 'Measurement', frame, source, { data });
    const retained = await framePredictionLayers(run, 'Measurement', frame, source, {
        data,
        mode: 'retained',
    });
    assert.deepEqual(layers, retained);
    assert.deepEqual(layers[0].frameInput, {
        hash: frame.frameHash,
        sourceHash: frame.sourceHash,
        timeMs: 750,
        width: 10,
        height: 20,
    });
    assert.deepEqual(layers[0].artifact, artifact);
    assert.deepEqual(
        await framePredictionLayers(run, 'Measurement', frame, source, {
            data,
            mode: 'annotations',
        }),
        [],
    );
});
