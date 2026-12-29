// tests/integration/models/video-frame-models.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { stagePredictions, validateAnnotations } from '../../../app/src/annotations/document.js';
import { annotationVisibleAt, retimeAnnotation } from '../../../app/src/annotations/editing.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { runSourceModels } from '../../../app/src/models/source-run.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { captureVideoFrame, modelInputMode } from '../../../app/src/viewers/frame-input.js';
import { framePredictionLayers } from '../../../app/src/viewers/predictions.js';

const signal = () => new AbortController().signal;
const video = { name: 'video.webm', mime: 'video/webm', blob: new Blob(['video']) };
const image = { name: 'frame.png', mime: 'image/png', blob: new Blob(['frame']) };
const registry = createNodeRegistry();
test('model compatibility distinguishes whole assets from source-bound frame inputs', () => {
    const model = modelStarter('ueyes-msinet-3s-fp16');
    const frames = {
        source: video,
        capture() {
            throw Error('Not needed');
        },
    };
    assert.equal(modelInputMode(model, video), undefined);
    assert.equal(modelInputMode(model, video, frames), 'frame');
    assert.equal(modelInputMode(model, { ...video }, frames), undefined);
    assert.equal(modelInputMode(model, image, frames), 'asset');
    assert.equal(modelInputMode({ ...model, formats: ['video', 'image'] }, video, frames), 'asset');
});
test('capture freezes the decoded frame timestamp before encode and validates source identity', async () => {
    const old = globalThis.OffscreenCanvas;
    const element = {
        srcObject: null,
        seeking: false,
        readyState: 2,
        videoWidth: 640,
        videoHeight: 320,
        currentTime: 2.25,
        pause() {
            this.paused = true;
        },
    };
    globalThis.OffscreenCanvas = class {
        getContext() {
            return {
                drawImage(v) {
                    assert.equal(v, element);
                    assert.equal(v.paused, true);
                },
            };
        }
        async convertToBlob() {
            element.currentTime = 8;
            return image.blob;
        }
    };
    try {
        const f = await captureVideoFrame(video, element, signal());
        assert.equal(f.timeMs, 2250);
        assert.equal(f.source, video);
        assert.equal(f.width, 640);
        assert.equal(f.height, 320);
        assert.equal(f.frameHash, await hashBlob(image.blob));
        await assert.rejects(
            captureVideoFrame({ ...video, reference: { hash: '0'.repeat(64) } }, element, signal()),
            /checksum/,
        );
        element.seeking = true;
        await assert.rejects(captureVideoFrame(video, element, signal()), /loading/);
        const abort = new AbortController();
        abort.abort();
        await assert.rejects(captureVideoFrame(video, element, abort.signal), {
            name: 'AbortError',
        });
    } finally {
        globalThis.OffscreenCanvas = old;
    }
});
test('mixed frame-model output targets the video and preserves input provenance through edits', async () => {
    const sourceHash = await hashBlob(video.blob),
        frameHash = await hashBlob(image.blob);
    const frame = {
        source: video,
        input: image,
        sourceHash,
        frameHash,
        timeMs: 2350,
        width: 640,
        height: 320,
    };
    const graph = new Blob(['graph']),
        sha256 = await hashBlob(graph);
    const models = ['ueyes-msinet-3s-fp16', 'yolox-nano'].map((id) => ({
        definition: { ...modelStarter(id), graphHash: sha256 },
        graph,
    }));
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
        let captures = 0;
        const frames = {
            source: video,
            async capture() {
                captures++;
                return frame;
            },
        };
        const runs = await runSourceModels(
            models,
            video,
            frames,
            registry,
            () => ({
                async browser(_blob, tensors) {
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
        assert.equal(captures, 1);
        assert.ok(runs.every((r) => r.input === image && r.frame === frame));
        const items = [];
        for (const outcome of runs) {
            if ('error' in outcome) throw outcome.error;
            items.push(
                ...(
                    await framePredictionLayers(
                        outcome.result,
                        outcome.model.definition.name,
                        frame,
                        video,
                    )
                ).flatMap((l) => l.annotations),
            );
        }
        assert.deepEqual(items.map((a) => a.geometry.type).sort(), ['box', 'heatmap', 'scanpath']);
        const staged = stagePredictions([], items, sourceHash);
        assert.ok(
            staged.every(
                (a) =>
                    a.reviewStatus === 'prediction' &&
                    a.assetHash === sourceHash &&
                    a.timeMs === 2350 &&
                    a.frameInput.hash === frameHash,
            ),
        );
        const moved = retimeAnnotation(staged[0], 3000, 3100);
        assert.equal(moved.frameInput.timeMs, 2350);
        assert.equal(annotationVisibleAt(moved, 2350), false);
        assert.equal(annotationVisibleAt(moved, 3050), true);
        assert.deepEqual(
            validateAnnotations(JSON.parse(JSON.stringify({ version: 1, items: [moved] })), [
                sourceHash,
            ]).items,
            [moved],
        );
        const reopened = await viewerSessionSample(await createViewerSession(video, [moved]));
        assert.deepEqual(reopened.viewerDraft.items, [moved]);
        const run = runs[0].result;
        await assert.rejects(
            framePredictionLayers(run, 'model', frame, { ...video }),
            /another source/,
        );
        await assert.rejects(
            framePredictionLayers(run, 'model', { ...frame, frameHash: '0'.repeat(64) }, video),
            /checksum/,
        );
        await assert.rejects(
            framePredictionLayers(run, 'model', { ...frame, timeMs: NaN }, video),
            /Invalid frame/,
        );
        await assert.rejects(
            framePredictionLayers(run, 'model', { ...frame, input: { ...image } }, video),
            /not bound/,
        );
        assert.throws(
            () =>
                validateAnnotations({
                    version: 1,
                    items: [{ ...moved, frameInput: { ...moved.frameInput, width: -1 } }],
                }),
            /frame provenance/,
        );
    } finally {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    }
});

test('frame acquisition failure is isolated from compatible whole-source models', async () => {
    const frameModel = { definition: modelStarter('ueyes-msinet-3s-fp16') };
    const wholeSource = {
        definition: { ...modelStarter('ueyes-msinet-7s-fp16'), formats: ['video'] },
    };
    const results = await runSourceModels(
        [frameModel, wholeSource],
        video,
        {
            source: video,
            async capture() {
                throw Error('Frame unavailable');
            },
        },
        registry,
        () => {
            throw Error('Whole-source runtime reached');
        },
        signal(),
    );
    assert.match(String(results[0].error), /Frame unavailable/);
    assert.match(String(results[1].error), /Whole-source runtime reached/);
    const abort = new AbortController();
    await assert.rejects(
        runSourceModels(
            [frameModel],
            video,
            {
                source: video,
                async capture() {
                    abort.abort();
                    throw Error('cancelled');
                },
            },
            registry,
            () => {
                throw Error('Must not execute');
            },
            abort.signal,
        ),
        { name: 'AbortError' },
    );
});
