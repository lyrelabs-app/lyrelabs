// tests/integration/sessions/document-prediction-convergence.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { normalizeRegions } from '../../../app/src/document/regions.js';
import {
    boundExecution,
    resolveFlowBindings,
    serviceSlots,
} from '../../../app/src/execution/flow-bindings.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { eligibleSourceFlow, executeSampleFlow } from '../../../app/src/flows/source-run.js';
import { builtinWorkflow } from '../../../app/src/recipes/catalogue.js';
import { PathTraversal } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/path-traversal.js';
import { executePrimaryPrediction } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-prediction.js';
import { AttentionService } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/attention-service.js';
import { createSession } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import {
    DocumentReadingTraversal,
    runDocumentLayout,
    runDocumentReading,
} from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/prediction-workflow.js';
import { mapReadingPath } from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/reading.js';
import { canStoreArtifact } from '../../../app/src/results/layers.js';
import { framePredictionLayers, predictionLayers } from '../../../app/src/viewers/predictions.js';

const signal = () => new AbortController().signal;
const registry = createNodeRegistry();
const sample = {
    name: 'page.png',
    mime: 'image/png',
    blob: new Blob(['synthetic png'], { type: 'image/png' }),
};
const regions = [{ id: 'r0', text: 'one two', x: 0.1, y: 0.2, w: 0.6, h: 0.1 }];
const response = {
    chunkLengths: [2],
    wordPath: [
        { wordIndex: 1, chunkIndex: 0, duration: 180, landingX: 0.25 },
        { wordIndex: 0, chunkIndex: 0, duration: 140 },
    ],
    latency: 9,
};
const layouts = [
    { id: 'paragraph', label: 'Paragraph', x: 0.1, y: 0.2, w: 0.6, h: 0.3, confidence: 0.9 },
];
function mockService(callback) {
    const requests = [];
    let closed = 0;
    return {
        requests,
        closed: () => closed,
        open: async () => {
            const listeners = new Set();
            let connected = true,
                spec;
            const emit = (data) => {
                for (const listener of [...listeners]) listener(data);
            };
            return {
                get isOpen() {
                    return connected;
                },
                send(payload) {
                    if (typeof payload === 'string') {
                        const message = JSON.parse(payload);
                        assert.equal(message.protocol, 'gaze-execution/1');
                        spec = message.spec;
                        emit(JSON.stringify({ type: 'inputReady', index: 0, offset: 0 }));
                        return;
                    }
                    const body = new TextDecoder().decode(payload);
                    requests.push({ spec, body });
                    const value = callback(spec, body);
                    if (value === undefined) return;
                    const bytes = new TextEncoder().encode(JSON.stringify(value));
                    emit(JSON.stringify({ type: 'binaryStart', size: bytes.length }));
                    emit(bytes);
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
function bindings(flow, server) {
    const selected = resolveFlowBindings(
        flow,
        new Map(),
        new Map(serviceSlots(flow).map((s) => [s, 'service'])),
        [{ id: 'service', name: 'Service', protocol: 'gaze-execution/1' }],
    );
    return boundExecution(selected, {
        openService: server.open,
        async browser() {
            throw Error('unexpected');
        },
        async chelys() {
            throw Error('unexpected');
        },
    });
}
const readingFlow = () =>
    builtinWorkflow('document-ocr-chelys').flows.find(
        (f) => f.id === 'document-learned-reading-chelys',
    );
const layoutFlow = () => builtinWorkflow('document-layout-chelys').flows[0];

test('provided native text and OCR-driven Flow share learned word-level predictions and pinned reading protocol', async () => {
    const server = mockService((spec, body) => {
        if (spec.path === '/api/ocr') {
            assert.equal(body, 'synthetic png');
            return { regions };
        }
        assert.equal(spec.path, '/api/reading?expected_checksum=reader-checksum');
        assert.deepEqual(JSON.parse(body), {
            words: ['one', 'two'],
            options: { temperature: 0.5 },
        });
        return response;
    });
    const flow = readingFlow();
    flow.nodes.at(-1).settings = {
        slot: 'reading',
        options: '{"temperature":0.5}',
        checksum: 'reader-checksum',
    };
    assert.deepEqual(serviceSlots(flow), ['ocr', 'reading']);
    assert(eligibleSourceFlow(flow, registry));
    const native = await runDocumentReading(
        sample,
        normalizeRegions(regions),
        { temperature: 0.5 },
        server.open,
        signal(),
        'reader-checksum',
    );
    const run = await executeSampleFlow(flow, registry, sample, signal(), bindings(flow, server));
    const output = run.outputs.get('reading').prediction;
    assert.deepEqual(output.value, native);
    assert(canStoreArtifact(output));
    assert.equal(server.requests.length, 3);
    assert.equal(server.closed(), 3);
    const mapped = mapReadingPath(native.words, native.response).scanpath;
    assert.equal(mapped[0].duration, 180);
    assert.equal(mapped[0].word, 'two');
    assert.equal(mapped[0].landingX, 0.25);
    const [layer] = predictionLayers(run, flow.name, sample, await hashBlob(sample.blob));
    assert.deepEqual(
        layer.annotations[0].geometry.points,
        mapped.map((p) => [p.x, p.y]),
    );
    assert.equal(layer.annotations[0].timeMs, undefined);
    assert.throws(() => predictionLayers(run, flow.name, sample, 'a'.repeat(64)), /another source/);
    const benchmark = new AttentionService(server.open);
    assert.deepEqual(
        await benchmark.reading(['one', 'two'], { temperature: 0.5 }, 'reader-checksum'),
        response,
    );
});

test('native primary reading consumes a single graph prediction across steps and retains legacy passes', async () => {
    const server = mockService(() => response),
        session = createSession('Page', 'image');
    const input = {
        session,
        canvas: {
            width: 100,
            height: 100,
            toBlob(fn) {
                fn(sample.blob);
            },
        },
        source: 'image',
        videoTime: 0,
        videoPaused: true,
        clock: () => 12,
        isCurrent: () => true,
        mode: 'learned-reading',
        objective: '',
        remote: true,
        server: {
            info: { reading: { name: 'Reader', checksum: 'reader-checksum' } },
            openTransport: server.open,
        },
        engine: {},
        optionsFor: () => ({}),
        regions,
        sequence: new PathTraversal(),
        readingTraversal: new DocumentReadingTraversal(),
        adaptive: false,
        signal: signal(),
    };
    const first = await executePrimaryPrediction(input),
        second = await executePrimaryPrediction(input),
        third = await executePrimaryPrediction(input);
    assert.equal(first.kind, 'sample');
    assert.equal(second.kind, 'sample');
    assert.equal(third.result.complete, true);
    assert.equal(first.result.fixation.word, 'two');
    assert.equal(second.result.fixation.word, 'one');
    assert.equal(first.track.readingPasses.length, 1);
    assert.equal(first.result.fixation.readingPassId, first.track.readingPasses[0].id);
    assert.equal(second.result.fixation.readingPassId, first.result.fixation.readingPassId);
    assert.equal(server.requests.length, 1);
});

test('remote layout uses the same graph, preserves confidence, and projects boxes onto PDF pages', async () => {
    const server = mockService((spec, body) => {
        assert.equal(body, 'synthetic png');
        assert.equal(spec.path, '/api/layout?options=%7B%7D');
        return { regions: layouts, latency: 5 };
    });
    const flow = layoutFlow(),
        native = await runDocumentLayout(sample, {}, server.open, signal());
    const run = await executeSampleFlow(flow, registry, sample, signal(), bindings(flow, server));
    assert.deepEqual(run.outputs.get('layout').prediction.value, native);
    assert.equal(native.regions[0].confidence, 0.9);
    assert.equal(native.regions[0].source, 'learned-layout');
    const document = { name: 'page.pdf', mime: 'application/pdf', blob: new Blob(['pdf']) };
    const frame = {
        source: document,
        input: sample,
        sourceHash: await hashBlob(document.blob),
        frameHash: await hashBlob(sample.blob),
        page: 2,
        timeMs: 12,
        width: 100,
        height: 100,
    };
    const [layer] = await framePredictionLayers(run, flow.name, frame, document);
    assert.equal(layer.annotations[0].page, 2);
    assert.equal(layer.annotations[0].frameInput.hash, frame.frameHash);
    assert.equal(layer.annotations[0].entity, 'paragraph');
});

test('missing service, invalid word mapping, invalid layout geometry and cancellation fail without publishing', async () => {
    const badReading = mockService(() => ({
        ...response,
        wordPath: [{ wordIndex: 5, chunkIndex: 0 }],
    }));
    await assert.rejects(
        runDocumentReading(sample, regions, {}, badReading.open, signal()),
        /Invalid artifact/,
    );
    const badLayout = mockService(() => ({ regions: [{ ...layouts[0], confidence: 2 }] }));
    await assert.rejects(
        runDocumentLayout(sample, {}, badLayout.open, signal()),
        /Invalid layout region/,
    );
    await assert.rejects(
        executeSampleFlow(layoutFlow(), registry, sample, signal()),
        /Bind a Chelys layout/,
    );
    const abort = new AbortController(),
        pending = mockService(() => {
            abort.abort();
        });
    await assert.rejects(runDocumentLayout(sample, {}, pending.open, abort.signal), /abort/i);
    assert.equal(pending.closed(), 1);
    const empty = mockService(() => {
        throw Error('unexpected');
    });
    const result = await runDocumentReading(sample, [], {}, empty.open, signal());
    assert.deepEqual(result.response.wordPath, []);
    assert.equal(empty.requests.length, 0);
});

test('adaptive document pass owns its completion and fixation budget policy', async () => {
    const { DocumentAttentionPass, documentFixationBudget } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/document-pass.js'
    );
    const pass = new DocumentAttentionPass(),
        policy = {
            automatic: true,
            reading: false,
            modelKind: 'saliency',
            adaptive: false,
            budget: 16,
        };
    assert.equal(documentFixationBudget(NaN, false), 16);
    assert.equal(documentFixationBudget(0, true), 64);
    assert.equal(documentFixationBudget(20, true), 20);
    assert.equal(pass.completionReason(policy), null);
    pass.fixations = 16;
    assert.equal(pass.completionReason(policy), 'fixation cap reached');
    assert.equal(pass.completionReason({ ...policy, automatic: false }), null);
    assert.equal(pass.completionReason({ ...policy, reading: true }), null);
    assert.equal(pass.completionReason({ ...policy, modelKind: 'scanpath' }), null);
    pass.coverage = { complete: () => true };
    assert.equal(pass.completionReason({ ...policy, adaptive: true }), 'attention target reached');
});

test('sequence reset invalidates pending results and prevents overlapping inference', async () => {
    const sequence = new PathTraversal();
    let resolve;
    const first = sequence.next(
        () =>
            new Promise((r) => {
                resolve = r;
            }),
        10,
    );
    sequence.reset();
    assert.equal(
        await sequence.next(() => {
            throw Error('overlap');
        }, 20),
        null,
    );
    resolve({ scanpath: [{ x: 0.1, y: 0.2 }] });
    assert.equal(await first, null);
    assert.equal(sequence.frameTimeMs, undefined);
    const result = await sequence.next(async () => ({ scanpath: [{ x: 0.5, y: 0.6 }] }), 20);
    assert.equal(result.fixation.x, 0.5);
    assert.equal(sequence.frameTimeMs, 20);
});

test('primary projection retains document and model metadata without a workspace host', async () => {
    const { primaryFixation } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-prediction.js'
    );
    const { DocumentAttentionPass } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/document-pass.js'
    );
    const pass = new DocumentAttentionPass(),
        track = { id: 'model' };
    pass.layout = { id: 'layout', page: 2, regions: [] };
    const result = { fixation: { x: 0.5, y: 0.5 }, chunk: { id: 'chunk', x: 0, y: 0, w: 1, h: 1 } };
    const input = {
        result,
        timestamp: 44,
        modelName: 'model',
        size: { frameWidth: 100, frameHeight: 200 },
        sourceFrameTimeMs: 30,
        page: 2,
        pass,
        adaptive: false,
        track,
        regions: [],
    };
    const projected = primaryFixation(input).fixation;
    assert.equal(projected.page, 2);
    assert.equal(projected.sourceFrameTimeMs, 30);
    assert.equal(projected.layoutPassId, 'layout');
    assert.equal(projected.attentionRegion.source, 'saliency-derived');
    primaryFixation(input);
    assert.equal(track.layoutPasses.length, 1);
    assert.equal(pass.fixations, 2);
});

test('generic document traversal uses embedded text and records the exact frame attachment identity', async () => {
    const { documentTextAttachment, readDocumentText } = await import(
        '../../../app/src/document/text-artifact.js'
    );
    const { bindDocumentFrames } = await import('../../../app/src/viewers/frame-input.js');
    const { runDocumentFlow } = await import('../../../app/src/flows/document-run.js');
    const { sourceRunReceipt } = await import('../../../app/src/flows/source-run.js');
    const source = {
        name: 'document.pdf',
        mime: 'application/pdf',
        blob: new Blob(['pdf'], { type: 'application/pdf' }),
    };
    const attachment = await documentTextAttachment(sample, regions, 'pdf-text');
    const second = await documentTextAttachment(
        sample,
        [{ ...regions[0], text: 'three four' }],
        'pdf-text',
    );
    let page = 1,
        revision = 0;
    const host = bindDocumentFrames(source, {
        rendered: () => ({
            page,
            blob: sample.blob,
            width: 100,
            height: 100,
            attachments: [page === 1 ? attachment : second],
        }),
        position: () => ({ timeMs: 0, playing: false, ended: false, revision }),
        pause() {},
        inspect() {},
        document: {
            position: () => ({ page, count: 2, revision, ready: true }),
            navigate(value) {
                page = value;
                return ++revision;
            },
        },
    });
    const flow = builtinWorkflow('document-embedded-text').flows.find(
        (f) => f.id === 'document-embedded-reading',
    );
    const server = mockService((spec, body) => {
        assert.equal(spec.path, '/api/reading');
        assert.deepEqual(JSON.parse(body).words, page === 1 ? ['one', 'two'] : ['three', 'four']);
        return response;
    });
    const runs = [];
    assert.equal(
        await runDocumentFlow({
            flow,
            registry,
            source,
            frames: host.source,
            models: bindings(flow, server),
            signal: signal(),
            stepsPerPage: 1,
            publish(result) {
                runs.push(result);
            },
        }),
        2,
    );
    assert.deepEqual(
        runs.map((result) =>
            result.run.outputs.get('reading').prediction.value.words.map((w) => w.word),
        ),
        [
            ['one', 'two'],
            ['three', 'four'],
        ],
    );
    assert.deepEqual(
        runs.map((result) => sourceRunReceipt(result.run).frame.page),
        [1, 2],
    );
    assert.deepEqual(
        runs.map((result) => sourceRunReceipt(result.run).frame.attachments[0].hash),
        [await hashBlob(attachment.blob), await hashBlob(second.blob)],
    );
    assert.equal(runs[0].frame.frameHash, runs[1].frame.frameHash);
    await assert.rejects(
        readDocumentText(
            {
                ...sample,
                blob: new Blob(['changed'], { type: 'image/png' }),
                attachments: [attachment],
            },
            signal(),
        ),
        /unrelated/,
    );
    await assert.rejects(readDocumentText(sample, signal()), /required/);
    await assert.rejects(
        readDocumentText({ ...sample, attachments: [attachment, second] }, signal()),
        /unique/,
    );
    host.dispose();
});

test('registered reading traversal commits one fixation at a time and resets on equal-pixel page transitions', async () => {
    const { documentTextAttachment } = await import('../../../app/src/document/text-artifact.js');
    const { bindDocumentFrames } = await import('../../../app/src/viewers/frame-input.js');
    const { runDocumentFlow } = await import('../../../app/src/flows/document-run.js');
    const { StatefulFlow } = await import('../../../app/src/flows/stateful.js');
    const source = {
        name: 'document.pdf',
        mime: 'application/pdf',
        blob: new Blob(['pdf'], { type: 'application/pdf' }),
    };
    const attachment = await documentTextAttachment(sample, regions, 'pdf-text');
    let page = 1,
        revision = 0;
    const host = bindDocumentFrames(source, {
        rendered: () => ({
            page,
            blob: sample.blob,
            width: 100,
            height: 100,
            attachments: [attachment],
        }),
        position: () => ({ timeMs: 0, playing: false, ended: false, revision }),
        pause() {},
        inspect() {},
        document: {
            position: () => ({ page, count: 2, revision, ready: true }),
            navigate(value) {
                page = value;
                return ++revision;
            },
        },
    });
    const flow = builtinWorkflow('document-embedded-text').flows.find(
        (f) => f.id === 'document-embedded-reading-step',
    );
    const server = mockService(() => response),
        runs = [];
    const models = bindings(flow, server);
    assert.equal(
        await runDocumentFlow({
            flow,
            registry,
            source,
            frames: host.source,
            models,
            signal: signal(),
            stepsPerPage: 8,
            decision: { node: 'reading', port: 'decision' },
            publish(result) {
                runs.push(result);
            },
        }),
        4,
    );
    assert.equal(server.requests.length, 2);
    assert.deepEqual(
        runs.map((r) => r.frame.page),
        [1, 1, 2, 2],
    );
    assert.deepEqual(
        runs.map(
            (r) => r.run.outputs.get('reading').prediction.value.response.wordPath[0].wordIndex,
        ),
        [1, 0, 1, 0],
    );
    assert.deepEqual(
        runs.map((r) => r.run.outputs.get('reading').decision.value),
        [0, 1, 0, 1],
    );
    const state = new StatefulFlow(flow, registry),
        context = {
            inputs: { sample: { type: 'asset', value: { ...sample, attachments: [attachment] } } },
            models,
        };
    const first = await state.prepare(context, signal());
    first.discard();
    const retry = await state.prepare(context, signal());
    assert.equal(
        retry.run.outputs.get('reading').prediction.value.response.wordPath[0].wordIndex,
        1,
    );
    retry.commit();
    const next = await state.prepare(context, signal());
    assert.equal(
        next.run.outputs.get('reading').prediction.value.response.wordPath[0].wordIndex,
        0,
    );
    next.commit();
    state.dispose();
    host.dispose();
});

test('native learned traversal discards unaccepted steps and resets without advancing or rerouting the reader', async () => {
    const reader = new DocumentReadingTraversal(),
        server = mockService(() => response);
    const load = async () => ({
        asset: sample,
        regions,
        options: {},
        open: server.open,
        checksum: 'reader-checksum',
    });
    let current = true;
    const first = await reader.next(load, signal(), () => current);
    assert.equal(first.prediction.response.wordPath[0].wordIndex, 1);
    current = false;
    assert.equal(first.accept(), false);
    current = true;
    const retry = await reader.next(load, signal(), () => current);
    assert.equal(retry.first, true);
    assert.equal(retry.accept(), true);
    const second = await reader.next(load, signal(), () => current);
    assert.equal(second.prediction.response.wordPath[0].wordIndex, 0);
    assert.equal(second.finished, true);
    assert.equal(second.accept(), true);
    assert.equal((await reader.next(load, signal(), () => current)).kind, 'complete');
    assert.equal(server.requests.length, 2);
    reader.reset();
    const restarted = await reader.next(load, signal(), () => current);
    assert.equal(restarted.first, true);
    restarted.discard();
    reader.reset();
});
test('OCR traversal caches extracted text for accepted steps and emits source-bound word highlight geometry', async () => {
    const { StatefulFlow } = await import('../../../app/src/flows/stateful.js');
    const flow = builtinWorkflow('document-ocr-chelys').flows.find(
        (f) => f.id === 'document-chelys-reading-step',
    );
    const server = mockService((spec) => (spec.path === '/api/ocr' ? { regions } : response)),
        state = new StatefulFlow(flow, registry);
    const context = {
        inputs: { sample: { type: 'asset', value: sample } },
        models: bindings(flow, server),
    };
    const first = await state.prepare(context, signal());
    const output = first.run.outputs.get('reading');
    const expected = mapReadingPath(output.prediction.value.words, output.prediction.value.response)
        .scanpath[0];
    const { geometry, label } = output.highlight.value.annotations[0];
    assert.equal(label, 'two');
    assert.deepEqual(geometry.points, [
        [expected.wordBox.x, expected.wordBox.y],
        [expected.wordBox.x + expected.wordBox.w, expected.wordBox.y + expected.wordBox.h],
    ]);
    first.commit();
    const next = await state.prepare(context, signal());
    assert.equal(
        next.run.outputs.get('reading').prediction.value.response.wordPath[0].wordIndex,
        0,
    );
    next.commit();
    assert.equal(server.requests.length, 2);
    state.dispose();
});
