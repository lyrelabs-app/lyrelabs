// tests/integration/sessions/playback-convergence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { stagePredictions } from '../../../app/src/annotations/document.js';
import { AnnotationHistory } from '../../../app/src/annotations/history.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { persistentModelRunner } from '../../../app/src/execution/stream-browser.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { appendPlaybackSample, runPlaybackModels } from '../../../app/src/models/playback-run.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { bindVideoFrames, sourceAssetHash } from '../../../app/src/viewers/frame-input.js';
import { SampleTabStore } from '../../../app/src/viewers/sample-tabs.js';

const source = { name: 'source.webm', mime: 'video/webm', blob: new Blob(['immutable video']) };
const input = { name: 'frame.png', mime: 'image/png', blob: new Blob(['pixels']) };
const graph = new Blob(['model graph']);
const registry = createNodeRegistry();

test('playback reuses selected model runtimes, skips seek-crossing results, and emits bounded source-bound previews', async () => {
    const sourceHash = await sourceAssetHash(source),
        frameHash = await hashBlob(input.blob),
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
    const position = { timeMs: 1000, playing: true, ended: false, revision: 0 },
        calls = new Map(),
        open = new Map(),
        closed = new Map(),
        samples = [];
    let captures = 0,
        pending = 0,
        maxPending = 0;
    const playback = {
        position: () => ({ ...position }),
        async capture() {
            captures++;
            return {
                source,
                input,
                sourceHash,
                frameHash,
                timeMs: position.timeMs,
                width: 640,
                height: 320,
            };
        },
        inspect() {},
    };
    try {
        await runPlaybackModels({
            models,
            source,
            frames: {
                source,
                capture() {
                    throw Error('Pause capture must not run');
                },
                playback,
            },
            registry,
            intervalMs: 250,
            signal: new AbortController().signal,
            runtime(model) {
                const id = model.definition.id;
                open.set(id, (open.get(id) ?? 0) + 1);
                return {
                    async browser() {
                        calls.set(id, (calls.get(id) ?? 0) + 1);
                        maxPending = Math.max(maxPending, ++pending);
                        try {
                            if (id === models[0].definition.id) {
                                if (captures === 1) {
                                    position.revision++;
                                    position.timeMs = 300;
                                }
                                const data = Array(48).fill(0);
                                data[22] = 1;
                                return {
                                    backend: 'wasm',
                                    sha256,
                                    tensors: {
                                        output: { dtype: 'float32', shape: [1, 1, 6, 8], data },
                                    },
                                };
                            }
                            const data = Array(3549 * 85).fill(0);
                            data.splice(0, 6, 20, 10, Math.log(10), Math.log(5), 0.9, 0.9);
                            return {
                                backend: 'wasm',
                                sha256,
                                tensors: {
                                    output: { dtype: 'float32', shape: [1, 3549, 85], data },
                                },
                            };
                        } finally {
                            pending--;
                        }
                    },
                    async chelys() {
                        throw Error('Unexpected service');
                    },
                    dispose() {
                        closed.set(id, (closed.get(id) ?? 0) + 1);
                    },
                };
            },
            onSample(sample) {
                samples.push(sample);
                position.timeMs += 500;
                if (samples.length === 2) position.ended = true;
            },
        });
        assert.equal(captures, 3);
        assert.equal(maxPending, 1);
        assert.deepEqual([...open.values()], [1, 1]);
        assert.deepEqual([...closed.values()], [1, 1]);
        assert.deepEqual([...calls.values()], [3, 3]);
        assert.deepEqual(
            samples.map((s) => s.timeMs),
            [300, 800],
        );
        assert.ok(
            samples.every(
                (s) =>
                    s.source === source &&
                    s.errors.length === 0 &&
                    s.layers.every((l) => l.preview),
            ),
        );
        assert.deepEqual(
            samples[0].layers.map((l) => l.id),
            samples[1].layers.map((l) => l.id),
        );
        const annotations = samples[0].layers.flatMap((l) => l.annotations);
        assert.deepEqual(annotations.map((a) => a.geometry.type).sort(), [
            'box',
            'heatmap',
            'scanpath',
        ]);
        assert.ok(
            annotations.every((a) => a.frameInput.timeMs === 300 && a.assetHash === sourceHash),
        );
        assert.ok(
            stagePredictions([], annotations, sourceHash).every(
                (a) => a.reviewStatus === 'prediction',
            ),
        );
    } finally {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    }
});

test('larger playback selections execute every model and release temporary runtimes before opening another', async () => {
    const sourceHash = await sourceAssetHash(source),
        frameHash = await hashBlob(input.blob),
        sha256 = await hashBlob(graph);
    const models = Array.from({ length: 6 }, (_, i) => ({
        definition: {
            ...modelStarter('ueyes-msinet-3s-fp16'),
            id: `sample-${i}`,
            graphHash: sha256,
        },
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
    const position = { timeMs: 1000, playing: true, ended: false, revision: 0 },
        calls = [],
        samples = [];
    let active = 0,
        maxActive = 0,
        disposed = 0,
        captures = 0;
    const playback = {
        position: () => ({ ...position }),
        async capture() {
            captures++;
            return {
                source,
                input,
                sourceHash,
                frameHash,
                timeMs: position.timeMs,
                width: 640,
                height: 320,
            };
        },
        inspect() {},
    };
    try {
        await runPlaybackModels({
            models,
            source,
            frames: { source, capture: playback.capture, playback },
            registry,
            intervalMs: 250,
            signal: new AbortController().signal,
            runtime(model) {
                maxActive = Math.max(maxActive, ++active);
                return {
                    async browser() {
                        calls.push(model.definition.id);
                        const data = Array(48).fill(0);
                        data[22] = 1;
                        return {
                            backend: 'wasm',
                            sha256,
                            tensors: { output: { dtype: 'float32', shape: [1, 1, 6, 8], data } },
                        };
                    },
                    async chelys() {
                        throw Error('Unexpected service');
                    },
                    dispose() {
                        active--;
                        disposed++;
                    },
                };
            },
            onSample(sample) {
                samples.push(sample);
                position.timeMs += 500;
                if (samples.length === 2) position.ended = true;
            },
        });
        assert.equal(captures, 2);
        assert.equal(maxActive, 1);
        assert.equal(active, 0);
        assert.equal(disposed, 12);
        assert.deepEqual(
            calls,
            [...models, ...models].map((model) => model.definition.id),
        );
        assert.ok(
            samples.every(
                (sample) => sample.errors.length === 0 && sample.layers.length === models.length,
            ),
            JSON.stringify(
                samples.map((sample) => ({ errors: sample.errors, layers: sample.layers.length })),
            ),
        );
    } finally {
        globalThis.createImageBitmap = oldBitmap;
        globalThis.OffscreenCanvas = oldCanvas;
    }
});

test('paused playback does not queue or capture frames and cancellation stops waiting', async () => {
    const abort = new AbortController();
    let captures = 0;
    const model = { definition: modelStarter('ueyes-msinet-3s-fp16') };
    const frames = {
        source,
        capture() {
            throw Error('Unexpected capture');
        },
        playback: {
            position: () => ({ timeMs: 0, playing: false, ended: false, revision: 0 }),
            capture() {
                captures++;
                throw Error('Unexpected capture');
            },
            inspect() {},
        },
    };
    const promise = runPlaybackModels({
        models: [model],
        source,
        frames,
        registry,
        runtime() {
            throw Error('Unexpected runtime');
        },
        signal: abort.signal,
        intervalMs: 500,
        onSample() {
            throw Error('Unexpected sample');
        },
    });
    setTimeout(() => abort.abort(), 20);
    await assert.rejects(promise, { name: 'AbortError' });
    assert.equal(captures, 0);
    await assert.rejects(
        runPlaybackModels({
            models: [{ definition: { ...model.definition, formats: ['video'] } }],
            source,
            frames,
            registry,
            runtime() {
                throw Error('Unexpected runtime');
            },
            signal: new AbortController().signal,
            intervalMs: 500,
            onSample() {},
        }),
        /frame-compatible/,
    );
});

test('bound video source invalidates seeks and releases source listeners', () => {
    const video = new EventTarget();
    Object.assign(video, {
        src: 'blob:source',
        currentTime: 1,
        paused: false,
        readyState: 2,
        seeking: false,
        ended: false,
        pause() {
            this.paused = true;
        },
    });
    const binding = bindVideoFrames(source, video, 'blob:source'),
        frames = binding.source.playback;
    assert.deepEqual(frames.position(), { timeMs: 1000, playing: true, ended: false, revision: 0 });
    video.dispatchEvent(new Event('seeking'));
    assert.equal(frames.position().revision, 1);
    frames.inspect(250);
    assert.equal(video.currentTime, 0.25);
    assert.equal(video.paused, true);
    binding.dispose();
    assert.throws(() => frames.position(), /changed/);
});

test('persistent browser runner sends graph once and terminates worker on disposal', async () => {
    const oldWorker = globalThis.Worker,
        posted = [];
    let workers = 0,
        terminated = 0;
    globalThis.Worker = class {
        constructor() {
            workers++;
        }
        postMessage(data) {
            posted.push(data);
            queueMicrotask(() =>
                this.onmessage({
                    data: {
                        result: {
                            backend: 'wasm',
                            sha256: 'a'.repeat(64),
                            tensors: { y: { dtype: 'float32', shape: [1], data: [1] } },
                        },
                    },
                }),
            );
        }
        terminate() {
            terminated++;
        }
    };
    const runner = persistentModelRunner(async () => {
        throw Error('Unexpected service');
    });
    try {
        const signal = new AbortController().signal;
        const tensors = { x: { dtype: 'float32', shape: [1], data: [1] } };
        await runner.browser(graph, tensors, 'wasm', signal);
        await runner.browser(graph, tensors, 'wasm', signal);
        assert.equal(workers, 1);
        assert.equal(posted[0].request.graph, graph);
        assert.equal(posted[1].request.graph, undefined);
        assert.equal(posted[1].initialize, false);
    } finally {
        runner.dispose();
        globalThis.Worker = oldWorker;
    }
    assert.equal(terminated, 1);
});

const annotation = {
    id: 'box',
    assetHash: 'a'.repeat(64),
    label: 'Object',
    geometry: {
        type: 'box',
        points: [
            [0.1, 0.2],
            [0.4, 0.5],
        ],
    },
    timeMs: 100,
};
test('annotation history persists with a sample tab, includes external commits, and isolates another tab', () => {
    const tabs = new SampleTabStore();
    tabs.open('a', source, []);
    tabs.open('b', input, []);
    tabs.commit('a', [annotation]);
    tabs.commit('a', [{ ...annotation, label: 'Edited' }]);
    tabs.open('a', source, []);
    const tab = tabs.get('a');
    assert.equal(tab.history.snapshot().canUndo, true);
    assert.equal(tabs.get('b').history.snapshot().canUndo, false);
    tabs.commit('a', tab.history.undo(tab.items), false);
    assert.deepEqual(tab.items, [annotation]);
    tabs.commit('a', tab.history.redo(tab.items), false);
    assert.equal(tab.items[0].label, 'Edited');
    tabs.commit('a', tab.history.undo(tab.items), false);
    tabs.commit('a', [{ ...annotation, label: 'Replacement' }]);
    assert.equal(tab.history.snapshot().canRedo, false);
    tabs.closeMany(['a'], 'a');
    assert.equal(tabs.get('a'), undefined);
});

test('annotation history rejects stale or invalid edits and bounds retained steps', () => {
    const history = new AnnotationHistory(2 * 1024 * 1024, 2);
    let items = [];
    for (let i = 0; i < 3; i++) {
        const next = [{ ...annotation, label: String(i) }];
        history.record(items, next);
        items = next;
    }
    assert.throws(() => history.undo([{ ...annotation, label: 'Outside edit' }]), /outside/);
    assert.throws(
        () =>
            history.record(items, [
                {
                    ...annotation,
                    geometry: {
                        type: 'box',
                        points: [
                            [0.5, 0.5],
                            [0.2, 0.2],
                        ],
                    },
                },
            ]),
        /positive/,
    );
    items = history.undo(items);
    assert.equal(items[0].label, '1');
    items = history.undo(items);
    assert.equal(items[0].label, '0');
    assert.equal(history.undo(items), undefined);
});

test('sample review window bounds count and size, never retains a different source', () => {
    let recent = [];
    const sample = { source, sequence: 0, timeMs: 0, layers: [], errors: [] };
    for (let i = 0; i < 12; i++) recent = appendPlaybackSample(recent, { ...sample, sequence: i });
    assert.deepEqual(
        recent.map((item) => item.sequence),
        [4, 5, 6, 7, 8, 9, 10, 11],
    );
    const large = { ...sample, errors: ['x'.repeat(1024 * 1024)] };
    for (let i = 0; i < 5; i++)
        recent = appendPlaybackSample(recent, { ...large, sequence: 12 + i });
    assert.equal(recent.length, 3);
    assert.equal(appendPlaybackSample(recent, { ...sample, source: { ...source } }).length, 1);
});
