// tests/integration/models/sample-models.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import {
    compatibleModel,
    modelKey,
    modelNode,
    parseModel,
    prepareModel,
} from '../../../app/src/models/definition.js';
import { runSavedModel } from '../../../app/src/models/run.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { modelAccount } from '../../../app/src/models/store.js';
import { captureLayer } from '../../../app/src/results/layers.js';

const registry = createNodeRegistry();
const parse = (model) => parseModel(JSON.stringify(model), registry);
const asset = (data, name, mime) => ({ name, mime, blob: new Blob([data], { type: mime }) });
const graph = new File(['fake graph'], 'test.onnx');
const signal = () => new AbortController().signal;
const noRemote = () => {
    throw Error('Unexpected remote call');
};

test('model starters validate; only one sample-connected model and complete graphs are accepted', () => {
    for (const kind of ['image', 'detections', 'tensor', 'chelys']) {
        const model = modelStarter(kind);
        assert.deepEqual(parse(model), model);
        assert.notEqual(modelKey(model), modelKey(modelStarter(kind)));
    }
    const model = modelStarter('tensor');
    assert.throws(() => parse({ ...model, formats: ['unsupported'] }), /Invalid model definition/);
    assert.throws(() => parse({ ...model, version: 0 }), /Invalid model definition/);
    const missing = structuredClone(model);
    missing.flow.edges.pop();
    assert.throws(() => parse(missing), /unconnected/);
    const duplicate = structuredClone(model);
    duplicate.flow.nodes.push({ ...modelNode(model), id: 'another' });
    duplicate.flow.edges.push({
        id: 'tensor-another',
        from: 'tensor',
        out: 'tensors',
        to: 'another',
        in: 'tensors',
    });
    assert.throws(() => parse(duplicate), /one model/);
    const disconnected = structuredClone(model);
    disconnected.flow.nodes[0] = {
        ...disconnected.flow.nodes[0],
        type: 'input.text',
        settings: { text: '{}' },
    };
    disconnected.flow.edges.shift();
    disconnected.flow.nodes[1] = {
        ...disconnected.flow.nodes[1],
        type: 'input.text',
        settings: { text: '{}' },
    };
    assert.throws(() => parse(disconnected), /one model/);
    assert.equal(compatibleModel(model, asset('x', 'data.json', 'application/json')), true);
    assert.equal(compatibleModel(model, asset('x', 'image.png', 'image/png')), false);
    assert.notEqual(modelAccount(null), modelAccount('demo'));
});

test('portable definitions exclude weights and enforce declared graph identity when imported', async () => {
    const starter = modelStarter('tensor');
    await assert.rejects(prepareModel(JSON.stringify(starter), registry), /nonempty ONNX/);
    const model = await prepareModel(JSON.stringify(starter), registry, graph);
    assert.equal(model.definition.graphHash, await hashBlob(graph));
    assert.equal(model.graphName, 'test.onnx');
    assert.equal(Object.hasOwn(model.definition, 'graph'), false);
    await assert.rejects(
        prepareModel(
            JSON.stringify(model.definition),
            registry,
            new File(['different'], 'wrong.onnx'),
        ),
        /checksum/,
    );
    const external = modelStarter('chelys');
    assert.equal((await prepareModel(JSON.stringify(external), registry)).graph, undefined);
    await assert.rejects(
        prepareModel(JSON.stringify(external), registry, graph),
        /External models/,
    );
});

test('two saved models execute independently on one sample, preserve provenance, and can retain results', async () => {
    const modelA = await prepareModel(JSON.stringify(modelStarter('tensor')), registry, graph);
    const modelB = await prepareModel(
        JSON.stringify(modelStarter('tensor')),
        registry,
        new File(['other graph'], 'other.onnx'),
    );
    const source = asset(
        '{"input":{"dtype":"float32","shape":[1,2],"data":[2,3]}}',
        'tensors.json',
        'application/json',
    );
    const hash = await hashBlob(source.blob);
    source.reference = { datasetId: 'dataset', recordId: 'record', hash };
    const runtime = {
        browser: async (blob, tensors, backend) => ({
            tensors: {
                output: {
                    ...tensors.input,
                    data: tensors.input.data.map((n) => (blob === graph ? n + n : n * n)),
                },
            },
            backend,
            sha256: await hashBlob(blob),
        }),
        chelys: noRemote,
    };
    const a = await runSavedModel(modelA, source, registry, runtime, signal());
    const b = await runSavedModel(modelB, source, registry, runtime, signal());
    assert.deepEqual(a.outputs.get('model').tensors.value.output.data, [4, 6]);
    assert.deepEqual(b.outputs.get('model').tensors.value.output.data, [4, 9]);
    assert.notEqual(a.id, b.id);
    const record = {
        id: 'record',
        assets: [{ hash, name: source.name, mime: source.mime, size: source.blob.size }],
    };
    const layer = await captureLayer(
        { run: a, recipe: modelA.definition, sample: source, serviceIds: new Map() },
        'model',
        'tensors',
        record,
        'dataset',
    );
    assert.equal(layer.models[0].hash, modelA.definition.graphHash);
    assert.equal(layer.recipeId, modelA.definition.id);
    await assert.rejects(
        runSavedModel({ ...modelA, graph: modelB.graph }, source, registry, runtime, signal()),
        /checksum mismatch/,
    );
    await assert.rejects(
        runSavedModel(modelA, asset('x', 'x.png', 'image/png'), registry, runtime, signal()),
        /incompatible/,
    );
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(runSavedModel(modelA, source, registry, runtime, abort.signal), /abort/i);
});

test('saved external model uses only its runtime-selected service and passes sample through existing protocol', async () => {
    const model = await prepareModel(JSON.stringify(modelStarter('chelys')), registry);
    const source = asset('image input', 'input.png', 'image/png');
    const result = asset('image output', 'output.png', 'image/png');
    const hash = await hashBlob(result.blob);
    const run = await runSavedModel(
        model,
        source,
        registry,
        {
            browser: noRemote,
            async chelys(slot, request) {
                assert.equal(slot, 'service');
                assert.equal(request.provider, 'transform.image');
                assert.equal(request.inputs[0], source);
                return {
                    assets: [result],
                    fields: {},
                    recipeHash: 'a'.repeat(64),
                    descriptors: [
                        { hash, name: result.name, mime: result.mime, size: result.blob.size },
                    ],
                };
            },
        },
        signal(),
    );
    assert.equal(run.outputs.get('asset').asset.value, result);
});

test('finite model batch bounds concurrency, isolates failures, and preserves selection order', async () => {
    const { runSavedModels } = await import('../../../app/src/models/run.js');
    const models = await Promise.all(
        [0, 1, 2, 3, 4, 5, 6].map((i) =>
            prepareModel(JSON.stringify({ ...modelStarter('chelys'), id: `batch-${i}` }), registry),
        ),
    );
    const source = asset('input', 'x.png', 'image/png');
    let active = 0,
        max = 0;
    const outcome = await runSavedModels(
        models,
        source,
        registry,
        (model) => ({
            browser: noRemote,
            async chelys() {
                active++;
                max = Math.max(max, active);
                try {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    if (model.definition.id === 'batch-1') throw Error('isolated failure');
                    return {
                        assets: [source],
                        fields: {},
                        recipeHash: 'a'.repeat(64),
                        descriptors: [
                            {
                                hash: await hashBlob(source.blob),
                                name: source.name,
                                mime: source.mime,
                                size: source.blob.size,
                            },
                        ],
                    };
                } finally {
                    active--;
                }
            },
        }),
        signal(),
    );
    assert.equal(max, 2);
    assert.equal(active, 0);
    assert.deepEqual(
        outcome.map((x) => x.model.definition.id),
        models.map((m) => m.definition.id),
    );
    assert.match(String(outcome[1].error), /isolated failure/);
    assert.ok([0, 2, 3, 4, 5, 6].every((i) => outcome[i].result));
    const abort = new AbortController();
    let started = 0;
    await assert.rejects(
        runSavedModels(
            models,
            source,
            registry,
            () => ({
                browser: noRemote,
                async chelys() {
                    started++;
                    abort.abort();
                    throw abort.signal.reason;
                },
            }),
            abort.signal,
        ),
        /abort/i,
    );
    assert.ok(started <= 2);
});

test('finite model batch serializes browser inference', async () => {
    const { runSavedModels } = await import('../../../app/src/models/run.js');
    const models = await Promise.all(
        [0, 1, 2].map((i) =>
            prepareModel(
                JSON.stringify({ ...modelStarter('tensor'), id: `browser-${i}` }),
                registry,
                graph,
            ),
        ),
    );
    let active = 0,
        max = 0;
    const source = asset(
        '{"input":{"dtype":"float32","shape":[1,2],"data":[2,3]}}',
        'data.json',
        'application/json',
    );
    const results = await runSavedModels(
        models,
        source,
        registry,
        () => ({
            chelys: noRemote,
            async browser(blob, tensors, backend) {
                active++;
                max = Math.max(max, active);
                try {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    return {
                        tensors: { output: tensors.input },
                        backend,
                        sha256: await hashBlob(blob),
                    };
                } finally {
                    active--;
                }
            },
        }),
        signal(),
    );
    assert.equal(max, 1);
    assert.ok(results.every((x) => x.result));
});

test('pinned saved model and authored workflow share live graph execution and lifecycle', async () => {
    const { savedModelProcessor } = await import('../../../app/src/streaming/saved-model.js');
    const { workflowProcessor } = await import('../../../app/src/streaming/workflow.js');
    const model = await prepareModel(JSON.stringify(modelStarter('tensor')), registry, graph);
    const source = asset(
        '{"input":{"dtype":"float32","shape":[1,2],"data":[2,3]}}',
        'tensors.json',
        'application/json',
    );
    let disposed = 0;
    const runtime = {
        async browser(blob, tensors, backend) {
            return { tensors, backend, sha256: await hashBlob(blob) };
        },
        chelys: noRemote,
        dispose() {
            disposed++;
        },
    };
    const definition = savedModelProcessor(model, registry, () => runtime);
    const live = await definition.open(signal());
    const packet = { sourceId: 'test', sequence: 0, timeMs: 0, asset: source };
    const result = await live.process(packet, signal());
    const authored = await workflowProcessor(
        model.definition.flow,
        registry,
        model.definition.formats,
        {
            openRuntime() {
                return {
                    models: {
                        browser: (_slot, ...args) => runtime.browser(graph, ...args),
                        chelys: noRemote,
                    },
                    dispose() {},
                };
            },
        },
    ).open(signal());
    const other = await authored.process(packet, signal());
    assert.deepEqual(result.outputs, other.outputs);
    assert.equal(result.provenance.flowHash, other.provenance.flowHash);
    assert.equal(result.provenance.model, modelKey(model.definition));
    assert.equal(result.provenance.runtime.sha256, model.definition.graphHash);
    assert.deepEqual(result.provenance.models, other.provenance.models);
    await assert.rejects(
        live.process({ ...packet, asset: asset('x', 'x.png', 'image/png') }, signal()),
        /incompatible/,
    );
    live.dispose();
    live.dispose();
    authored.dispose();
    assert.equal(disposed, 1);
    await assert.rejects(live.process(packet, signal()), /closed/);
    const corrupt = await savedModelProcessor(
        { ...model, graph: new Blob(['wrong']) },
        registry,
        () => runtime,
    ).open(signal());
    await assert.rejects(corrupt.process(packet, signal()), /checksum mismatch/);
    corrupt.dispose();
});

test('remote graph preflight requires explicit service bindings before opening resources', async () => {
    const { workflowProcessor } = await import('../../../app/src/streaming/workflow.js');
    const model = modelStarter('chelys');
    let opened = 0;
    const processor = workflowProcessor(model.flow, registry, model.formats, {
        openRuntime() {
            opened++;
            throw Error('unexpected');
        },
    });
    assert.equal(processor.external, true);
    await assert.rejects(async () => processor.open(signal()), /service slots/);
    assert.equal(opened, 0);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(async () => processor.open(abort.signal), /abort/i);
    assert.equal(opened, 0);
});

test('registered model runs expose the verified source receipt and actual bound model identity to the common archive', async () => {
    const { runSourceModels } = await import('../../../app/src/models/source-run.js');
    const { sourceRunReceipt, bindCompletedSourceRun } = await import(
        '../../../app/src/flows/source-run.js'
    );
    const { encodeRun, decodeRun } = await import('../../../app/src/flows/run-archive.js');
    const model = await prepareModel(JSON.stringify(modelStarter('tensor')), registry, graph);
    const source = asset(
        '{"input":{"dtype":"float32","shape":[1,2],"data":[2,3]}}',
        'tensors.json',
        'application/json',
    );
    const outcomes = await runSourceModels(
        [model],
        source,
        null,
        registry,
        () => ({
            browser: async (blob, tensors, backend) => ({
                tensors: { output: { ...tensors.input, data: Float32Array.of(4, 6) } },
                backend,
                sha256: await hashBlob(blob),
            }),
            chelys: noRemote,
        }),
        signal(),
    );
    const run = outcomes[0].result;
    assert(run, String(outcomes[0].error));
    assert.equal(sourceRunReceipt(run, source).sourceHash, await hashBlob(source.blob));
    assert.deepEqual(run.runtimeBindings.graphs, [
        { slot: modelNode(model.definition).settings.slot, hash: model.definition.graphHash },
    ]);
    const archive = await encodeRun(run, registry, 0, 0),
        decoded = await decodeRun(archive.blob, registry, {
            flowHash: run.flowHash,
            sequence: 0,
            timeMs: 0,
        });
    assert.equal(decoded.sourceInput.sourceHash, await hashBlob(source.blob));
    assert.deepEqual(
        decoded.run.outputs.get('model').tensors.value.output.data,
        Float32Array.of(4, 6),
    );
    await assert.rejects(bindCompletedSourceRun(run, { ...source }), /does not match/);
});
