// tests/examples/sessions/document-convergence.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { validateAnnotations } from '../../../app/src/annotations/document.js';
import { duplicateAnnotation, retimeAnnotation } from '../../../app/src/annotations/editing.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import {
    documentPageAt,
    documentReplayStep,
    onDocumentPage,
    validateDocumentTimeline,
} from '../../../app/src/document/page-identity.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { runSourceModels } from '../../../app/src/models/source-run.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { resourceEnabled, setResourceOverride } from '../../../app/src/projects/tasks.js';
import { editableSessionSample } from '../../../app/src/recipes/packages/lyrelabs.attention-models/annotation-projection.js';
import { supportsEditableAnalysis } from '../../../app/src/recipes/packages/lyrelabs.attention-models/session-support.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { bindDocumentFrames, modelInputMode } from '../../../app/src/viewers/frame-input.js';
import { framePredictionLayers } from '../../../app/src/viewers/predictions.js';
import { compatibleTools, defaultViewerProfile } from '../../../app/src/viewers/tools.js';

const signal = () => new AbortController().signal;
const load = async () =>
    unpackSession(
        new Blob([
            await readFile(
                new URL('../../../examples/sessions/document/pdf-replay.lyrelabs', import.meta.url),
            ),
        ]),
    );

test('bundled multi-page PDF promotes observations into one editable document with separate page and time identities', async () => {
    const row = await load(),
        before = structuredClone(row);
    assert.ok(supportsEditableAnalysis(row));
    const { sample, excluded } = await editableSessionSample(row),
        items = sample.viewerDraft.items;
    assert.equal(excluded, 0);
    assert.deepEqual(row, before);
    assert.equal(items.length, 9);
    assert.deepEqual([...new Set(items.map((a) => a.page))], [1, 2, 3]);
    assert.deepEqual(sample.viewerDocumentTimeline.visits, row.stimulusEvents);
    assert.equal(sample.viewerDocumentTimeline.durationMs, 10000);
    for (const page of [1, 2, 3])
        assert.equal(items.filter((a) => onDocumentPage(a, page)).length, 3);
    assert.ok(
        items.every(
            (a) => a.page === a.observationInput.page && a.timeMs === a.observationInput.timeMs,
        ),
    );
    const edited = retimeAnnotation(items[3], 4000, 4050),
        copy = duplicateAnnotation({ ...edited, page: 3 }, 'copied');
    assert.equal(copy.page, 3);
    assert.equal(copy.observationInput.page, 2);
    assert.equal(copy.observationInput.timeMs, items[3].timeMs);
    const reopened = await viewerSessionSample(
        await unpackSession(await packSession(await createViewerSession(sample, [...items, copy]))),
    );
    assert.deepEqual(reopened.viewerDocumentTimeline, sample.viewerDocumentTimeline);
    assert.deepEqual(reopened.viewerDraft.items.at(-1), copy);
    assert.equal(await hashBlob(reopened.blob), await hashBlob(row.media));
    assert.throws(() => validateAnnotations({ version: 1, items: [{ ...copy, page: 0 }] }), /page/);
    assert.throws(
        () => validateDocumentTimeline({ durationMs: 1, visits: [{ page: 1, timeMs: 2 }] }),
        /visit/,
    );
    assert.throws(
        () =>
            validateDocumentTimeline({
                durationMs: 4,
                visits: [
                    { page: 1, timeMs: 3 },
                    { page: 2, timeMs: 2 },
                ],
            }),
        /visit/,
    );
    assert.ok(compatibleTools('pdf', defaultViewerProfile('vision')).some((t) => t.id === 'box'));
});

test('missing observation pages follow recorded visits; invalid document visit fails explicitly', async () => {
    const row = await load();
    delete row.events[3].page;
    const { sample } = await editableSessionSample(row);
    assert.equal(sample.viewerDraft.items[3].page, 2);
    await assert.rejects(
        editableSessionSample({ ...row, stimulusEvents: [{ timeMs: 0, page: 0 }] }),
        /page visit/,
    );
});

test('source page snapshot shares one inference input, preserves original page and input hash, rejects expired bindings', async () => {
    const row = await load(),
        { sample } = await editableSessionSample(row);
    const png = new Blob(
        [
            await readFile(
                new URL('../../../examples/sessions/document/document.png', import.meta.url),
            ),
        ],
        { type: 'image/png' },
    );
    const graph = new Blob(['test weights']),
        sha256 = await hashBlob(graph);
    const models = ['ueyes-msinet-3s-fp16', 'yolox-nano'].map((id) => ({
        definition: { ...modelStarter(id), graphHash: sha256 },
        graph,
    }));
    let time = 3300;
    const binding = bindDocumentFrames(sample, {
        rendered: () => ({ page: 2, blob: png, width: 640, height: 320 }),
        position: () => ({ timeMs: time, playing: false, ended: false, revision: 0 }),
        pause() {},
        inspect() {},
    });
    assert.equal(modelInputMode(models[0].definition, sample, binding.source), 'frame');
    assert.equal(modelInputMode(models[0].definition, sample), undefined);
    assert.equal(
        modelInputMode(
            { ...models[0].definition, formats: ['image', 'pdf'] },
            sample,
            binding.source,
        ),
        'asset',
    );
    const oldBitmap = globalThis.createImageBitmap,
        oldCanvas = globalThis.OffscreenCanvas;
    globalThis.createImageBitmap = async () => ({ width: 640, height: 320, close() {} });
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
        const outcomes = await runSourceModels(
            models,
            sample,
            binding.source,
            createNodeRegistry(),
            () => ({
                async browser(_graph, tensors) {
                    time = 9999;
                    if (tensors.input) {
                        const data = Array(48).fill(0);
                        data[22] = 1;
                        return {
                            backend: 'wasm',
                            sha256,
                            tensors: { output: { dtype: 'float32', shape: [1, 1, 6, 8], data } },
                        };
                    }
                    const data = Array(3549 * 85).fill(0);
                    data.splice(0, 6, 20, 10, Math.log(10), Math.log(5), 0.9, 0.9);
                    return {
                        backend: 'wasm',
                        sha256,
                        tensors: { output: { dtype: 'float32', shape: [1, 3549, 85], data } },
                    };
                },
                async chelys() {
                    throw Error('Unexpected service');
                },
            }),
            signal(),
        );
        assert.equal(outcomes[0].frame, outcomes[1].frame);
        assert.equal(outcomes[0].frame.timeMs, 3300);
        const annotations = [];
        for (const outcome of outcomes) {
            if ('error' in outcome) throw outcome.error;
            annotations.push(
                ...(
                    await framePredictionLayers(
                        outcome.result,
                        outcome.model.definition.name,
                        outcome.frame,
                        sample,
                    )
                ).flatMap((l) => l.annotations),
            );
        }
        assert.deepEqual(annotations.map((a) => a.geometry.type).sort(), [
            'box',
            'heatmap',
            'scanpath',
        ]);
        const hash = await hashBlob(png);
        assert.ok(
            annotations.every(
                (a) =>
                    a.page === 2 &&
                    a.frameInput.page === 2 &&
                    a.frameInput.hash === hash &&
                    a.timeMs === 3300,
            ),
        );
        assert.equal(annotations.filter((a) => onDocumentPage(a, 1)).length, 0);
        await assert.rejects(
            framePredictionLayers(
                outcomes[0].result,
                'model',
                { ...outcomes[0].frame, page: undefined },
                sample,
            ),
            /page binding/,
        );
        binding.dispose();
        await assert.rejects(binding.source.capture(signal()), /document changed/);
    } finally {
        binding.dispose();
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    }
});

test('provider visibility uses its own catalogue resource rather than an attention capability flag', () => {
    const empty = { enabled: ['objects'], custom: [], additions: {} };
    assert.equal(resourceEnabled(empty, 'model-provider', 'attention.browser', false), false);
    const included = setResourceOverride(
        empty,
        { kind: 'model-provider', id: 'attention.browser' },
        'include',
    );
    assert.ok(resourceEnabled(included, 'model-provider', 'attention.browser', false));
    assert.ok(!resourceEnabled(included, 'model-provider', 'attention.device', false));
    assert.ok(
        resourceEnabled(
            { ...empty, enabled: ['attention'] },
            'model-provider',
            'attention.device',
            false,
        ),
    );
});

test('recorded PDF playback stops at page transitions without jumping over short visits', () => {
    const timeline = validateDocumentTimeline({
        durationMs: 1000,
        visits: [
            { page: 1, timeMs: 0 },
            { page: 2, timeMs: 20 },
            { page: 3, timeMs: 30 },
            { page: 2, timeMs: 50 },
        ],
    });
    assert.equal(documentPageAt(timeline, 0), 1);
    assert.equal(documentPageAt(timeline, 21), 2);
    assert.deepEqual(documentReplayStep(timeline, 0, 100), { page: 2, timeMs: 20, ended: false });
    assert.deepEqual(documentReplayStep(timeline, 20, 100), { page: 3, timeMs: 30, ended: false });
    assert.deepEqual(documentReplayStep(timeline, 30, 100), { page: 2, timeMs: 50, ended: false });
    assert.deepEqual(documentReplayStep(timeline, 999, 100), {
        page: 2,
        timeMs: 1000,
        ended: true,
    });
    assert.throws(() => documentReplayStep(timeline, NaN, 5), /position/);
});

test('document frame host survives natural page changes, skips unavailable frames and invalidates explicit seeks', async () => {
    const sample = {
        name: 'doc.pdf',
        mime: 'application/pdf',
        blob: new Blob(['pdf']),
        viewerDocumentTimeline: {
            durationMs: 1000,
            visits: [
                { page: 1, timeMs: 0 },
                { page: 2, timeMs: 500 },
            ],
        },
    };
    const png = (page) => ({
        page,
        blob: new Blob([`page${page}`], { type: 'image/png' }),
        width: 20,
        height: 30,
    });
    let frame = png(1),
        timeMs = 100,
        revision = 0,
        playing = true;
    const host = bindDocumentFrames(
        sample,
        {
            rendered: () => frame,
            position: () => ({ timeMs, revision, playing, ended: false }),
            pause() {
                playing = false;
            },
            inspect(ms) {
                revision++;
                timeMs = ms;
            },
        },
        true,
    );
    const first = await host.source.playback.capture(signal());
    assert.equal(first.page, 1);
    assert.equal(playing, true);
    frame = null;
    timeMs = 500;
    await assert.rejects(host.source.playback.capture(signal()), /finish loading/);
    frame = png(2);
    const second = await host.source.playback.capture(signal());
    assert.equal(second.page, 2);
    assert.equal(second.timeMs, 500);
    assert.notEqual(first.frameHash, second.frameHash);
    assert.equal(host.source.playback.position().revision, 0);
    const pending = host.source.playback.capture(signal());
    host.source.playback.inspect(100);
    await assert.rejects(pending, /position changed/);
    frame = png(1);
    await host.source.capture(signal());
    assert.equal(playing, false);
    host.dispose();
    assert.throws(() => host.source.playback.position(), /document changed/);
    const { feedbackSessionScope } = await import('../../../app/src/flows/explore.js');
    assert.notEqual(
        await feedbackSessionScope(sample, new Map()),
        await feedbackSessionScope(
            {
                ...sample,
                viewerDocumentTimeline: { durationMs: 1000, visits: [{ page: 2, timeMs: 0 }] },
            },
            new Map(),
        ),
    );
});
