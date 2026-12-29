// tests/integration/evaluation/result-layers.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { decodeDetections } from '../../../app/src/domains/vision/detections.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { addNode, connect, parseFlow } from '../../../app/src/flows/graph.js';
import { sampleScope } from '../../../app/src/flows/sample.js';
import { setProjectScope } from '../../../app/src/projects/scope.js';
import {
    browserDetectionRecipe,
    browserModelRecipe,
    sequenceFileRecipe,
    sequenceRecipe,
} from '../../../app/src/recipes/catalogue.js';
import {
    canStoreArtifact,
    captureLayer,
    dependsOnSample,
    linkedAnnotationResults,
    stageLinkedResult,
} from '../../../app/src/results/layers.js';
import {
    addResultLayer,
    applyAnnotation,
    copyResultToDraft,
    createAnnotationSession,
    rebaseAnnotation,
    removeResultLayer,
    validateDatasetAnnotation,
} from '../../../app/src/session/annotation.js';
import {
    annotationWorkspace,
    attachResultLayer,
} from '../../../app/src/session/annotation-workspace.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';

const project = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const registry = createNodeRegistry();
async function fixture(text = 'AACCGGNN') {
    const blob = new Blob([text], { type: 'text/plain' });
    const asset = {
        name: 'sample.txt',
        mime: blob.type,
        size: blob.size,
        hash: await hashBlob(blob),
    };
    const record = {
        id: 'record',
        modality: 'text',
        source: 'local',
        assets: [asset],
        fields: { label: 'original' },
    };
    const config = {
        version: 1,
        id: 'dataset',
        name: 'Sample',
        targetCount: 1,
        quotas: [{ modality: 'text', source: 'local', count: 1 }],
        settings: {
            fields: [
                { key: 'label', label: 'Label', type: 'text' },
                { key: 'length', label: 'Length', type: 'number' },
                { key: 'prediction', label: 'Prediction', type: 'json' },
            ],
        },
    };
    const sample = {
        name: asset.name,
        mime: asset.mime,
        blob,
        reference: { datasetId: config.id, recordId: record.id, hash: asset.hash },
    };
    return { sample, record, dataset: { config, records: [record] } };
}
async function sequenceCapture() {
    const f = await fixture();
    const recipe = sequenceFileRecipe;
    const flow = structuredClone(recipe.flows[0]);
    const run = await executeFlow(flow, registry, undefined, {
        inputs: { sample: { type: 'asset', value: f.sample } },
    });
    return { ...f, flow, capture: { run, recipe, sample: f.sample, serviceIds: new Map() } };
}
test('sample-derived result layers survive archives, preserve independent runs and never implicitly publish', async () => {
    const { dataset, record, capture, flow } = await sequenceCapture();
    const a = await captureLayer(capture, 'length', 'length', record, dataset.config.id);
    const b = await captureLayer(capture, 'gc', 'fraction', record, dataset.config.id);
    assert.equal(a.artifact.value, 8);
    assert.equal(b.artifact.value, 4 / 6);
    assert.equal(a.flowHash, await hashBlob(new Blob([JSON.stringify(capture.run.document)])));
    flow.nodes[0].x = 999;
    assert.notEqual(flow.nodes[0].x, capture.run.document.nodes[0].x);
    const row = createAnnotationSession(dataset.config, record, project);
    row.annotation.draft.values.label = 'reviewer draft';
    row.annotation = addResultLayer(addResultLayer(row.annotation, a), b);
    assert.throws(() => addResultLayer(row.annotation, a), /Duplicate/);
    const restored = await unpackSession(await packSession(row), row.id);
    assert.deepEqual(restored.annotation, row.annotation);
    assert.equal(restored.media, null);
    assert.equal(restored.annotation.draft.values.length, '');
    assert.deepEqual(applyAnnotation(dataset, restored.annotation, project).records[0].fields, {
        label: 'reviewer draft',
    });
    const edit = copyResultToDraft(row.annotation, a.id, 'length');
    assert.equal(edit.values.length, '8');
    assert.throws(() => copyResultToDraft(row.annotation, a.id, 'label'), /invalid text/);
    row.annotation.draft = edit;
    const published = applyAnnotation(dataset, row.annotation, project);
    assert.deepEqual(published.records[0].fields, { label: 'reviewer draft', length: 8 });
    assert.equal(rebaseAnnotation(row.annotation, published.records[0]).layers.length, 2);
    assert.equal(removeResultLayer(row.annotation, b.id).layers.length, 1);
    assert.equal(row.annotation.layers.length, 2);
    assert.deepEqual(dataset.records[0].fields, { label: 'original' });
});
test('output retention rejects unrelated nodes, substituted samples, stale records and non-JSON values', async () => {
    const { dataset, record, capture, sample } = await sequenceCapture();
    await assert.rejects(
        captureLayer(capture, 'file', 'asset', record, dataset.config.id),
        /structured output/,
    );
    await assert.rejects(
        captureLayer(
            { ...capture, sample: { ...sample } },
            'length',
            'length',
            record,
            dataset.config.id,
        ),
        /Run input/,
    );
    await assert.rejects(
        captureLayer(
            capture,
            'length',
            'length',
            { ...record, assets: [{ ...record.assets[0], hash: 'b'.repeat(64) }] },
            dataset.config.id,
        ),
        /Sample content/,
    );
    const wrong = { ...sample, blob: new Blob(['TTTTTTTT'], { type: sample.mime }) };
    const run = await executeFlow(capture.run.document, registry, undefined, {
        inputs: { sample: { type: 'asset', value: wrong } },
    });
    await assert.rejects(
        captureLayer(
            { ...capture, sample: wrong, run },
            'length',
            'length',
            record,
            dataset.config.id,
        ),
        /Sample content/,
    );
    const unrelated = await executeFlow(sequenceRecipe.flows[0], registry, undefined, {
        inputs: { sample: { type: 'asset', value: sample } },
    });
    assert(!dependsOnSample(unrelated.document, 'length'));
    await assert.rejects(
        captureLayer({ ...capture, run: unrelated }, 'length', 'length', record, dataset.config.id),
        /structured output/,
    );
    const cycle = {};
    cycle.self = cycle;
    for (const value of [
        new Blob(['x']),
        new Float32Array([1]),
        { nested: NaN },
        cycle,
        'x'.repeat(1024 * 1024 + 1),
    ])
        assert.equal(canStoreArtifact({ type: 'json.object', value }), false);
    const layer = await captureLayer(capture, 'length', 'length', record, dataset.config.id);
    const row = createAnnotationSession(dataset.config, record, project);
    assert.throws(
        () =>
            validateDatasetAnnotation({
                ...row.annotation,
                layers: [{ ...layer, artifact: { type: 'number', value: Infinity } }],
            }),
        /Invalid/,
    );
    assert.throws(
        () => addResultLayer(row.annotation, { ...layer, assetHash: 'c'.repeat(64) }),
        /Invalid/,
    );
});
test('parallel model branches retain their actual graph identity, slot and backend', async () => {
    const { dataset, record, sample } = await fixture(
        '{"input":{"dtype":"float32","shape":[1],"data":[2]}}',
    );
    const recipe = browserModelRecipe;
    let flow = structuredClone(recipe.flows[0]);
    flow.nodes[0] = { ...flow.nodes[0], type: 'asset.read-text', settings: {} };
    flow = addNode(flow, registry, 'input.sample', 1, 0, 0);
    const source = flow.nodes.at(-1);
    flow = connect(flow, registry, { from: source.id, out: 'asset', to: 'source', in: 'asset' });
    flow = addNode(flow, registry, 'model.onnx', 1, 400, 230);
    const second = flow.nodes.at(-1);
    second.settings.slot = 'second';
    second.settings.backend = 'webgpu';
    flow = connect(flow, registry, {
        from: 'tensor',
        out: 'tensors',
        to: second.id,
        in: 'tensors',
    });
    const run = await executeFlow(flow, registry, undefined, {
        inputs: { sample: { type: 'asset', value: sample } },
        models: {
            async browser(slot, inputs, backend) {
                return {
                    tensors: {
                        output: {
                            dtype: 'float32',
                            shape: [1],
                            data: [inputs.input.data[0] * (slot === 'second' ? 3 : 2)],
                        },
                    },
                    backend,
                    sha256: (slot === 'second' ? 'b' : 'a').repeat(64),
                };
            },
            async chelys() {
                throw Error('Unexpected remote call');
            },
        },
    });
    const capture = { run, recipe, sample, serviceIds: new Map() };
    const a = await captureLayer(capture, 'model', 'tensors', record, dataset.config.id);
    const b = await captureLayer(capture, second.id, 'tensors', record, dataset.config.id);
    assert.deepEqual(a.artifact.value.output.data, [4]);
    assert.deepEqual(b.artifact.value.output.data, [6]);
    assert.deepEqual(a.models, [
        { nodeId: 'model', slot: 'model', runtime: 'onnx', hash: 'a'.repeat(64), backend: 'wasm' },
    ]);
    assert.deepEqual(b.models, [
        {
            nodeId: second.id,
            slot: 'second',
            runtime: 'onnx',
            hash: 'b'.repeat(64),
            backend: 'webgpu',
        },
    ]);
    assert.equal(a.runId, b.runId);
    assert.equal(a.assetHash, b.assetHash);
});
test('Chelys result metadata preserves provider and service provenance without retaining output blobs', async () => {
    const { dataset, record, sample } = await fixture();
    const flow = {
        schemaVersion: 1,
        id: 'remote',
        name: 'Remote',
        nodes: [
            { id: 'source', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} },
            {
                id: 'remote',
                type: 'model.chelys-media',
                version: 1,
                x: 200,
                y: 0,
                settings: { slot: 'service', provider: 'test.provider', options: '{}', row: '{}' },
            },
        ],
        edges: [{ id: 'edge', from: 'source', out: 'asset', to: 'remote', in: 'a' }],
    };
    const run = await executeFlow(flow, registry, undefined, {
        inputs: { sample: { type: 'asset', value: sample } },
        models: {
            async browser() {
                throw Error('Unexpected browser call');
            },
            async chelys() {
                return {
                    assets: [{ name: sample.name, mime: sample.mime, blob: sample.blob }],
                    descriptors: record.assets,
                    fields: { label: 'generated' },
                    recipeHash: 'a'.repeat(64),
                };
            },
        },
    });
    const capture = {
        run,
        recipe: { id: 'remote-example', version: 1 },
        sample,
        serviceIds: new Map([['service', 'test-service']]),
    };
    const layer = await captureLayer(capture, 'remote', 'metadata', record, dataset.config.id);
    assert.deepEqual(layer.models, [
        {
            nodeId: 'remote',
            slot: 'service',
            runtime: 'chelys',
            hash: 'a'.repeat(64),
            provider: 'test.provider',
            serviceId: 'test-service',
        },
    ]);
    assert.equal(layer.artifact.value.fields.label, 'generated');
    await assert.rejects(
        captureLayer(capture, 'remote', 'result', record, dataset.config.id),
        /structured output/,
    );
    await assert.rejects(
        captureLayer(
            { ...capture, serviceIds: new Map() },
            'remote',
            'metadata',
            record,
            dataset.config.id,
        ),
        /provenance/,
    );
});
test('normalized detector validates score, shapes, coordinate bounds and image identity', async () => {
    const tensors = {
        boxes: { dtype: 'float32', shape: [2, 4], data: [0.1, 0.2, 0.5, 0.6, 0, 0, 1, 1] },
        scores: { dtype: 'float32', shape: [2], data: [0.9, 0.2] },
        classes: { dtype: 'int32', shape: [2], data: [3, 4] },
    };
    const names = { boxes: 'boxes', scores: 'scores', classes: 'classes' };
    assert.deepEqual(decodeDetections(tensors, names, 0.5), [
        { box: [0.1, 0.2, 0.5, 0.6], score: 0.9, classId: 3 },
    ]);
    assert.deepEqual(decodeDetections(tensors, names, 1), []);
    for (const invalid of [
        { ...tensors, boxes: { ...tensors.boxes, data: [0.1, 0.2, 1.5, 0.6, 0, 0, 1, 1] } },
        { ...tensors, classes: { ...tensors.classes, dtype: 'float32' } },
        { ...tensors, scores: { ...tensors.scores, shape: [1, 2] } },
    ])
        assert.throws(() => decodeDetections(invalid, names, 0.5));
    const image = {
        name: 'image.png',
        mime: 'image/png',
        blob: new Blob(['synthetic image bytes']),
    };
    const result = await registry.get('vision.decode-boxes', 1).execute(
        {
            image: { type: 'asset', value: image },
            tensors: { type: 'tensor.map', value: tensors },
        },
        { ...names, threshold: 0.5 },
        new AbortController().signal,
        { inputs: {} },
    );
    assert.equal(result.detections.value.sourceHash, await hashBlob(image.blob));
    assert.equal(result.detections.value.detections.length, 1);
    assert.doesNotThrow(() => parseFlow(JSON.stringify(browserDetectionRecipe.flows[0]), registry));
});
test('retaining output creates or extends the matching draft and rejects stale scope', async () => {
    const { dataset, record, capture } = await sequenceCapture();
    const a = await captureLayer(capture, 'length', 'length', record, dataset.config.id);
    const b = await captureLayer(capture, 'gc', 'fraction', record, dataset.config.id);
    try {
        setProjectScope(project);
        const scope = sampleScope();
        assert(await attachResultLayer(dataset, a, scope));
        const first = annotationWorkspace.snapshot.opened;
        assert.equal(first.dirty, true);
        assert.equal(first.row.annotation.layers.length, 1);
        first.row.annotation.draft.values.label = 'editing';
        assert(await attachResultLayer(dataset, b, scope));
        const second = annotationWorkspace.snapshot.opened;
        assert.equal(second.row.id, first.row.id);
        assert.equal(second.row.annotation.layers.length, 2);
        assert.equal(second.row.annotation.draft.values.label, 'editing');
        await assert.rejects(attachResultLayer(dataset, a, scope), /Duplicate/);
        await assert.rejects(
            attachResultLayer(dataset, a, scope, () => false),
            /changed/,
        );
        setProjectScope(other);
        await assert.rejects(attachResultLayer(dataset, a, scope), /changed/);
    } finally {
        annotationWorkspace.update({ opened: null, busy: false });
        setProjectScope(null);
    }
});
test('a specific detection can be promoted to a box or evidence draft without changing its prediction', async () => {
    const { dataset, record, sample } = await fixture();
    const image = {
        ...sample,
        mime: 'image/png',
        name: 'sample.png',
        blob: new Blob(['image'], { type: 'image/png' }),
    };
    const asset = {
        name: image.name,
        mime: image.mime,
        size: image.blob.size,
        hash: await hashBlob(image.blob),
    };
    const imageRecord = { ...record, modality: 'image', assets: [asset] };
    image.reference = { ...sample.reference, hash: asset.hash };
    const config = {
        ...dataset.config,
        settings: {
            fields: [
                { key: 'box', label: 'Box', type: 'box' },
                { key: 'evidence', label: 'Evidence', type: 'evidence' },
            ],
        },
    };
    const flow = {
        schemaVersion: 1,
        id: 'detections',
        name: 'Detections',
        nodes: [
            { id: 'source', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} },
            {
                id: 'tensor-text',
                type: 'input.text',
                version: 1,
                x: 0,
                y: 100,
                settings: {
                    text: JSON.stringify({
                        boxes: { dtype: 'float32', shape: [1, 4], data: [0.1, 0.2, 0.5, 0.6] },
                        scores: { dtype: 'float32', shape: [1], data: [0.8] },
                        classes: { dtype: 'int32', shape: [1], data: [2] },
                    }),
                },
            },
            { id: 'tensor', type: 'tensor.parse', version: 1, x: 200, y: 100, settings: {} },
            {
                id: 'decode',
                type: 'vision.decode-boxes',
                version: 1,
                x: 400,
                y: 100,
                settings: { boxes: 'boxes', scores: 'scores', classes: 'classes', threshold: 0.5 },
            },
        ],
        edges: [
            { id: 'image-decode', from: 'source', out: 'asset', to: 'decode', in: 'image' },
            { id: 'text-tensor', from: 'tensor-text', out: 'text', to: 'tensor', in: 'text' },
            { id: 'tensor-decode', from: 'tensor', out: 'tensors', to: 'decode', in: 'tensors' },
        ],
    };
    const run = await executeFlow(flow, registry, undefined, {
        inputs: { sample: { type: 'asset', value: image } },
    });
    const layer = await captureLayer(
        { run, recipe: { id: 'detector', version: 1 }, sample: image, serviceIds: new Map() },
        'decode',
        'detections',
        imageRecord,
        config.id,
    );
    let annotation = addResultLayer(
        createAnnotationSession(config, imageRecord, project).annotation,
        layer,
    );
    assert.throws(() => copyResultToDraft(annotation, layer.id, 'box'), /Select a detection/);
    annotation = { ...annotation, draft: copyResultToDraft(annotation, layer.id, 'box', 0) };
    annotation = { ...annotation, draft: copyResultToDraft(annotation, layer.id, 'evidence', 0) };
    const published = applyAnnotation({ config, records: [imageRecord] }, annotation, project);
    assert.deepEqual(published.records[0].fields.box, [0.1, 0.2, 0.5, 0.6]);
    assert.deepEqual(published.records[0].fields.evidence, [
        [{ assetIndex: 0, bbox: [0.1, 0.2, 0.5, 0.6] }],
    ]);
    assert.deepEqual(annotation.layers[0], layer);
    assert.throws(
        () =>
            addResultLayer(createAnnotationSession(config, imageRecord, project).annotation, {
                ...layer,
                artifact: {
                    ...layer.artifact,
                    value: { ...layer.artifact.value, sourceHash: 'b'.repeat(64) },
                },
            }),
        /different image/,
    );
});

test('linked result review uses registered annotation outputs and exact asset instances', async () => {
    const { dataset, record, capture } = await sequenceCapture();
    const original = await captureLayer(capture, 'length', 'length', record, dataset.config.id);
    const asset = { ...record.assets[0], name: 'image.png', mime: 'image/png' };
    const base = { ...record, assets: [asset, { ...asset, name: 'other.png' }] };
    const layer = {
        ...original,
        assetIndex: 1,
        artifact: {
            type: 'viewer.annotations',
            value: {
                sourceHash: asset.hash,
                annotations: [
                    { geometry: { type: 'point', points: [[0.4, 0.6]] }, label: 'position' },
                ],
            },
        },
    };
    const ref = { hash: asset.hash, assetIndex: 1 };
    assert.deepEqual(linkedAnnotationResults([layer], base, ref, []), [layer]);
    assert.deepEqual(linkedAnnotationResults([layer], base, { ...ref, assetIndex: 0 }, []), []);
    assert.throws(
        () => stageLinkedResult(layer, dataset.config.id, base, { ...ref, assetIndex: 0 }, []),
        /another record asset/,
    );
    const items = stageLinkedResult(layer, dataset.config.id, base, ref, []);
    assert.equal(items[0].sourceInstanceId, 'record-asset-1');
    assert.equal(items[0].reviewStatus, 'prediction');
    assert.equal(items[0].derivedFrom, layer.id);
    assert.deepEqual(stageLinkedResult(layer, dataset.config.id, base, ref, items), items);
    assert.deepEqual(linkedAnnotationResults([layer], base, ref, items), []);
});
