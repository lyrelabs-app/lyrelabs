// tests/integration/models/ocr-convergence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import {
    boundExecution,
    resolveFlowBindings,
    serviceSlots,
} from '../../../app/src/execution/flow-bindings.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { workflowEntries } from '../../../app/src/flows/library.js';
import {
    eligibleSourceFlow,
    executeSampleFlow,
    sourceModes,
} from '../../../app/src/flows/source-run.js';
import { clearBitmapCache } from '../../../app/src/media/shared-bitmap.js';
import { initialTasks } from '../../../app/src/projects/tasks.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import { runDocumentOcr } from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/ocr-workflow.js';
import { readingFixation } from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/reading.js';
import { captureLayer, validateLayer } from '../../../app/src/results/layers.js';
import { workflowProcessor } from '../../../app/src/streaming/workflow.js';
import { framePredictionLayers, predictionLayers } from '../../../app/src/viewers/predictions.js';

const registry = createNodeRegistry(),
    signal = () => new AbortController().signal;
const asset = () => ({
    name: 'sample.png',
    mime: 'image/png',
    blob: new Blob(['synthetic png'], { type: 'image/png' }),
});
const workflow = (backend, reading = false) =>
    builtinWorkflow(`document-ocr-${backend}`).flows[reading ? 1 : 0];
const expected = [
    { id: 'r0', text: 'First', x: 0, y: 0.25, w: 0.25, h: 0.25 },
    { id: 'r1', text: 'Second', x: 0.5, y: 0.5, w: 0.25, h: 0.25 },
];
function mockBrowser(t, detect) {
    const before = { bitmap: globalThis.createImageBitmap, detector: globalThis.TextDetector };
    let closed = 0;
    globalThis.createImageBitmap = async () => ({
        width: 100,
        height: 100,
        close() {
            closed++;
        },
    });
    globalThis.TextDetector = class {
        detect(bitmap) {
            assert.equal(bitmap.width, 100);
            return (
                detect?.() ??
                Promise.resolve([
                    { rawValue: 'First', boundingBox: { x: -25, y: 25, width: 50, height: 25 } },
                    { rawValue: 'Second', boundingBox: { x: 50, y: 50, width: 25, height: 25 } },
                    { rawValue: ' ', boundingBox: { x: 0, y: 0, width: 2, height: 2 } },
                ])
            );
        }
    };
    t.after(() => {
        globalThis.createImageBitmap = before.bitmap;
        globalThis.TextDetector = before.detector;
    });
    return () => closed;
}
function mockService(sample, regions = expected) {
    let requests = 0,
        closed = 0;
    return {
        requests: () => requests,
        closed: () => closed,
        open: async () => {
            const listeners = new Set();
            const emit = (x) => {
                for (const listener of [...listeners]) listener(x);
            };
            let connected = true;
            return {
                get isOpen() {
                    return connected;
                },
                send(payload) {
                    if (typeof payload === 'string') {
                        requests++;
                        const message = JSON.parse(payload);
                        assert.equal(message.protocol, 'gaze-execution/1');
                        assert.equal(message.operation, 'execute');
                        assert.deepEqual(message.spec, {
                            path: '/api/ocr',
                            method: 'POST',
                            contentType: 'image/png',
                        });
                        assert.equal(message.inputs[0].size, sample.blob.size);
                        emit(JSON.stringify({ type: 'inputReady', index: 0, offset: 0 }));
                        return;
                    }
                    assert.equal(new TextDecoder().decode(payload), 'synthetic png');
                    const data = new TextEncoder().encode(JSON.stringify({ regions }));
                    emit(JSON.stringify({ type: 'binaryStart', size: data.length }));
                    emit(data);
                    emit(JSON.stringify({ type: 'binaryEnd' }));
                },
                close() {
                    connected = false;
                    closed++;
                },
                onMessage(fn) {
                    listeners.add(fn);
                    return () => listeners.delete(fn);
                },
                onClose() {
                    return () => {};
                },
                onError() {
                    return () => {};
                },
            };
        },
    };
}
function bind(flow, service) {
    const bindings = resolveFlowBindings(flow, new Map(), new Map([['ocr', 'trusted']]), [
        { id: 'trusted', name: 'Trusted OCR', protocol: 'gaze-execution/1' },
    ]);
    const models = boundExecution(bindings, {
        openService: service.open,
        async browser() {
            throw Error('unexpected browser');
        },
        async chelys() {
            throw Error('unexpected media');
        },
    });
    return { bindings, models };
}
test('native browser OCR and Explore use identical registered graphs and source-bound editable text boxes', async (t) => {
    const closed = mockBrowser(t),
        sample = asset(),
        hash = await hashBlob(sample.blob),
        flow = workflow('browser');
    const native = await runDocumentOcr(sample, signal());
    const run = await executeSampleFlow(flow, registry, sample, signal());
    assert.deepEqual(native, { sourceHash: hash, backend: 'browser', regions: expected });
    assert.deepEqual(run.outputs.get('ocr').regions.value, native);
    const [layer] = predictionLayers(run, flow.name, sample, hash);
    assert.deepEqual(
        layer.annotations.map((a) => [a.entity, a.label, a.geometry]),
        expected.map((r) => [
            r.id,
            r.text,
            {
                type: 'box',
                points: [
                    [r.x, r.y],
                    [r.x + r.w, r.y + r.h],
                ],
            },
        ]),
    );
    assert.throws(() => predictionLayers(run, flow.name, sample, 'a'.repeat(64)), /another source/);
    await clearBitmapCache();
    assert.equal(closed(), 1);
    assert(eligibleSourceFlow(flow, registry));
    assert.deepEqual(sourceModes(flow, sample), ['asset']);
    assert(
        workflowEntries(initialTasks('general', ['language'])).some((w) => w.flow.id === flow.id),
    );
});
test('derived reading order uses the exact native region visit algorithm without inferred fixation times', async (t) => {
    mockBrowser(t);
    const sample = asset(),
        flow = workflow('browser', true),
        hash = await hashBlob(sample.blob);
    const run = await executeSampleFlow(flow, registry, sample, signal());
    const [layer] = predictionLayers(run, flow.name, sample, hash);
    const first = readingFixation(expected, []),
        second = readingFixation(expected, [first]);
    assert.equal(readingFixation(expected, [first, second]), null);
    assert.deepEqual(layer.annotations[0].geometry, {
        type: 'reading-path',
        points: [
            [first.x, first.y],
            [second.x, second.y],
        ],
    });
    assert.equal(layer.annotations[0].timeMs, undefined);
});
test('Chelys OCR requires an explicit service slot and uses the same native and general transport contract', async () => {
    const sample = asset(),
        flow = workflow('chelys'),
        server = mockService(sample);
    assert.deepEqual(serviceSlots(flow), ['ocr']);
    assert.throws(
        () => resolveFlowBindings(flow, new Map(), new Map(), []),
        /service for slot ocr/,
    );
    await assert.rejects(
        executeSampleFlow(flow, registry, sample, signal()),
        /Bind a Chelys OCR service/,
    );
    const { models } = bind(flow, server);
    const native = await runDocumentOcr(sample, signal(), server.open);
    const run = await executeSampleFlow(flow, registry, sample, signal(), models);
    assert.deepEqual(run.outputs.get('ocr').regions.value, native);
    assert.equal(native.backend, 'chelys');
    assert.equal(server.requests(), 2);
    assert.equal(server.closed(), 2);
});
test('external OCR provenance survives dataset result capture and is required for upstream reading output', async () => {
    const sample = asset(),
        hash = await hashBlob(sample.blob),
        flow = workflow('chelys', true),
        server = mockService(sample);
    sample.reference = { datasetId: 'dataset', recordId: 'record', hash };
    const record = {
        id: 'record',
        assets: [{ name: sample.name, mime: sample.mime, hash, size: sample.blob.size }],
    };
    const { models, bindings } = bind(flow, server),
        run = await executeSampleFlow(flow, registry, sample, signal(), models);
    const capture = {
        run,
        recipe: { id: 'document-ocr-chelys', version: 1 },
        sample,
        serviceIds: bindings.serviceIds,
    };
    const layer = await captureLayer(capture, 'reading', 'annotations', record, 'dataset');
    assert.deepEqual(layer.services, [{ nodeId: 'ocr', slot: 'ocr', serviceId: 'trusted' }]);
    assert.deepEqual(layer.models, []);
    assert.doesNotThrow(() => validateLayer(JSON.parse(JSON.stringify(layer)), 'dataset', record));
    await assert.rejects(
        captureLayer(
            { ...capture, serviceIds: new Map() },
            'reading',
            'annotations',
            record,
            'dataset',
        ),
        /service provenance/,
    );
});
test('OCR graphs run through live processors and document frame projection with source identity', async () => {
    const sample = asset(),
        flow = workflow('chelys'),
        server = mockService(sample),
        { models, bindings } = bind(flow, server);
    const processor = workflowProcessor(flow, registry, ['image'], {
        serviceIds: bindings.serviceIds,
        openRuntime: () => ({ models, dispose() {} }),
    });
    assert.equal(processor.external, true);
    assert.throws(
        () => workflowProcessor(flow, registry, ['image']).open(signal()),
        /Bind all workflow service slots/,
    );
    const runtime = processor.open(signal());
    const live = await runtime.process(
        { sourceId: 'camera', sequence: 0, timeMs: 42, asset: sample },
        signal(),
    );
    assert.deepEqual(live.provenance.services, [
        { nodeId: 'ocr', slot: 'ocr', serviceId: 'trusted' },
    ]);
    assert.deepEqual(live.outputs['ocr.regions'].value.regions, expected);
    runtime.dispose();
    const document = { name: 'document.pdf', mime: 'application/pdf', blob: new Blob(['pdf']) };
    const frame = {
        source: document,
        input: sample,
        sourceHash: await hashBlob(document.blob),
        frameHash: await hashBlob(sample.blob),
        timeMs: 321,
        page: 2,
        width: 100,
        height: 100,
    };
    const run = await executeSampleFlow(flow, registry, sample, signal(), models);
    const [layer] = await framePredictionLayers(run, flow.name, frame, document);
    assert(
        layer.annotations.every(
            (a) =>
                a.assetHash === frame.sourceHash &&
                a.page === 2 &&
                a.timeMs === 321 &&
                a.frameInput.hash === frame.frameHash,
        ),
    );
});
test('browser OCR closes decoded images on cancellation and rejects non-image inputs', async (t) => {
    const abort = new AbortController(),
        closed = mockBrowser(t, async () => {
            abort.abort();
            return [];
        });
    await assert.rejects(runDocumentOcr(asset(), abort.signal), /abort/i);
    await clearBitmapCache();
    assert.equal(closed(), 1);
    await assert.rejects(
        runDocumentOcr(
            { name: 'sample.txt', mime: 'text/plain', blob: new Blob(['data']) },
            signal(),
        ),
        /format|image/i,
    );
});

test('service requirements filter by each node protocol, reject mixed slot protocols and bind independent services', () => {
    const flow = structuredClone(workflow('chelys'));
    const media = {
        id: 'media',
        type: 'model.chelys-media',
        version: 1,
        x: 0,
        y: 0,
        settings: {
            ...registry.get('model.chelys-media', 1).defaults,
            slot: 'media',
            provider: 'example',
        },
    };
    flow.nodes.push(media);
    const gaze = { id: 'gaze', name: 'Gaze endpoint', protocol: 'gaze-execution/1' };
    const mediaService = { id: 'media', name: 'Media endpoint', protocol: 'media-execution/1' };
    assert.throws(
        () =>
            resolveFlowBindings(
                flow,
                new Map(),
                new Map([
                    ['ocr', 'media'],
                    ['media', 'media'],
                ]),
                [gaze, mediaService],
            ),
        /service for slot ocr/,
    );
    const bound = resolveFlowBindings(
        flow,
        new Map(),
        new Map([
            ['ocr', 'gaze'],
            ['media', 'media'],
        ]),
        [gaze, mediaService],
    );
    assert.equal(bound.remote.get('ocr'), gaze);
    assert.equal(bound.remote.get('media'), mediaService);
    media.settings.slot = 'ocr';
    assert.match(validateGraph(flow, registry).errors.join(' '), /Conflicting service protocols/);
    assert.throws(() => serviceSlots(flow, registry), /Conflicting service protocols/);
    assert.throws(
        () => resolveFlowBindings(flow, new Map(), new Map(), []),
        /Conflicting service protocols/,
    );
});
