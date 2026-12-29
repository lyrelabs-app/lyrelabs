// tests/contracts/platform/refactored-boundaries.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PopupController } from '../../../app/src/extension/popup-controller.js';
import { DocumentAttentionPass } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/document-pass.js';
import { createRun } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js';
import { LiveAnalysis } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/live-analysis.js';
import { runOfflineAnalysis } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/offline-analysis.js';
import { ViewStore } from '../../../app/src/workspace/state/view-store.js';

function job(dispose = () => {}) {
    return {
        run: createRun({ name: 'fixture', kind: 'heuristic' }),
        infer: async () => null,
        backend: () => 'CPU',
        dispose,
    };
}

test('view store emits immutable changes, ignores equal values and releases listeners', () => {
    const store = new ViewStore({ value: 1 });
    const seen = [];
    const remove = store.subscribe((value) => seen.push(value));
    store.update({ value: 1 });
    store.update({ value: 2 });
    assert.deepEqual(seen, [{ value: 2 }]);
    assert.ok(Object.isFrozen(seen[0]));
    remove();
    store.update({ value: 3 });
    assert.equal(seen.length, 1);
});

test('cancel live analysis while the provider loads releases the late worker', async () => {
    const live = new LiveAnalysis();
    let release;
    let disposed = 0;
    const pending = live.start({
        keys: ['one'],
        createJob: () =>
            new Promise((resolve) => {
                release = resolve;
            }),
        isCurrent: () => true,
        onPrediction: () => {},
        onError: () => {},
    });
    assert.equal(live.loading, true);
    assert.equal(live.stop(), null);
    release(
        job(() => {
            disposed++;
        }),
    );
    assert.equal(await pending, false);
    assert.equal(live.busy, false);
    assert.equal(disposed, 1);
});

test('failed offline provider initialization disposes the already created jobs', async () => {
    let disposed = 0;
    const original = { id: 'session', kind: 'image', events: [] };
    await assert.rejects(
        runOfflineAnalysis({
            snapshot: original,
            blob: new Blob(),
            kind: 'image',
            keys: ['first', 'second'],
            signal: new AbortController().signal,
            duration: 0,
            createJob: async (key) => {
                if (key === 'second') throw Error('unavailable');
                return job(() => {
                    disposed++;
                });
            },
            openDocument: async () => {
                throw Error('unexpected');
            },
            onProgress: () => {},
            onStatus: () => {},
        }),
        /unavailable/,
    );
    assert.equal(disposed, 1);
    assert.deepEqual(original.events, []);
});

test('document pass caches density, records coverage and clears page-specific state', () => {
    const pass = new DocumentAttentionPass();
    const map = Float32Array.from([1, 0, 0, 0]);
    const result = pass.applyDensity(
        { map, width: 2, height: 2 },
        { frameWidth: 100, frameHeight: 100 },
        [],
        [],
        false,
    );
    assert.ok(result.fixation);
    const fixation = { ...result.fixation, timestamp: 0 };
    pass.visit(fixation, true);
    assert.equal(pass.fixations, 1);
    assert.equal(fixation.navigation, 'attention-coverage');
    assert.equal(pass.coverage.covered, 1);
    pass.reset();
    assert.equal(pass.coverage, null);
    assert.equal(pass.map, null);
    assert.deepEqual(pass.chunks, []);
});

test('popup controller prepares permitted tab and requests side panel directly', async () => {
    const calls = [];
    const api = {
        tabs: { query: async () => [{ id: 7, url: 'https://example.test' }] },
        runtime: {
            sendMessage: async (message) => {
                calls.push(message);
            },
        },
        sidePanel: {
            setOptions: async (options) => {
                calls.push(options);
            },
            open: (options) => {
                calls.push(options);
                return Promise.resolve();
            },
        },
    };
    const popup = new PopupController(api);
    await assert.rejects(popup.openLive(), /unavailable/);
    assert.equal(await popup.prepareLive(), true);
    const opening = popup.openLive();
    assert.deepEqual(calls.at(-1), { tabId: 7 });
    await opening;
    await popup.openWorkspace(true);
    assert.deepEqual(calls.at(-1), { type: 'open-dashboard', tabId: 7, snapshot: true });
    api.tabs.query = async () => [{ id: 8, url: 'chrome://settings' }];
    assert.equal(await popup.prepareLive(), false);
    await assert.rejects(popup.openLive(), /unavailable/);
});

test('primary predictor rejects incompatible goals and discards obsolete asynchronous results', async () => {
    const { executePrimaryPrediction } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-prediction.js'
    );
    const { createSession } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js'
    );
    const { PathTraversal } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/path-traversal.js'
    );
    let calls = 0;
    let current = true;
    const input = {
        session: createSession('fixture', 'image'),
        canvas: { width: 100, height: 100 },
        source: 'image',
        page: undefined,
        videoTime: 0,
        videoPaused: true,
        clock: () => 50,
        isCurrent: () => current,
        mode: 'goal',
        objective: 'incorrect',
        remote: false,
        server: null,
        engine: {
            name: 'fixture',
            backend: 'CPU',
            predict: async () => {
                calls++;
                current = false;
                return { fixation: { x: 0.5, y: 0.5 }, latency: 0 };
            },
        },
        spec: { name: 'fixture', kind: 'next-fixation', task: 'target' },
        checksum: null,
        optionsFor: () => ({}),
        regions: [],
        sequence: new PathTraversal(),
        pass: new DocumentAttentionPass(),
        adaptive: false,
        clip: {},
        lastClipTime: null,
        audio: {},
        attachAudio: async () => false,
    };
    assert.equal((await executePrimaryPrediction(input)).kind, 'stop');
    assert.equal(calls, 0);
    assert.equal((await executePrimaryPrediction({ ...input, objective: 'target' })).kind, 'stale');
    assert.equal(calls, 1);
    assert.deepEqual(input.session.events, []);
});

test('video scanpaths follow playback with recurring paths or complete once on a paused frame', async () => {
    const { executePrimaryPrediction } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-prediction.js'
    );
    const { createSession } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js'
    );
    const { PathTraversal } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/path-traversal.js'
    );
    let calls = 0;
    const input = {
        session: createSession('video', 'video'),
        canvas: { width: 100, height: 100 },
        source: 'video',
        videoTime: 10,
        videoPaused: true,
        videoPredictionMode: 'continuous',
        clock: () => 50,
        isCurrent: () => true,
        mode: 'free',
        objective: '',
        remote: false,
        server: null,
        engine: {
            name: 'fixture',
            backend: 'CPU',
            predict: async () => {
                calls++;
                return {
                    scanpath: [
                        { x: 0.2, y: 0.3, duration: 100 },
                        { x: 0.5, y: 0.6, duration: 100 },
                    ],
                };
            },
        },
        spec: { name: 'fixture', kind: 'scanpath' },
        checksum: null,
        optionsFor: () => ({}),
        regions: [],
        sequence: new PathTraversal(),
        pass: new DocumentAttentionPass(),
        adaptive: false,
        clip: {},
        lastClipTime: null,
        audio: {},
        attachAudio: async () => false,
    };
    assert.equal((await executePrimaryPrediction(input)).kind, 'wait');
    assert.equal(calls, 0);
    input.videoPaused = false;
    const first = await executePrimaryPrediction(input);
    assert.equal(first.result.fixation.x, 0.2);
    assert.equal(first.track.sampling, 'video-frame-sequence-v1');
    assert.equal(first.sourceFrameTimeMs, 10);
    input.videoTime = 110;
    const second = await executePrimaryPrediction(input);
    assert.equal(second.result.fixation.x, 0.5);
    assert.equal(second.sourceFrameTimeMs, 10);
    assert.equal(calls, 1);
    input.videoTime = 210;
    const renewed = await executePrimaryPrediction(input);
    assert.equal(renewed.result.fixation.x, 0.2);
    assert.equal(renewed.sourceFrameTimeMs, 210);
    assert.equal(calls, 2);
    input.sequence = new PathTraversal();
    input.videoPredictionMode = 'frame';
    input.videoPaused = true;
    const frozen = await executePrimaryPrediction(input);
    assert.equal(frozen.track.sampling, 'video-single-frame-v1');
    assert.notEqual(frozen.track.id, first.track.id);
    assert.equal((await executePrimaryPrediction(input)).result.fixation.x, 0.5);
    assert.equal((await executePrimaryPrediction(input)).result.complete, true);
    assert.equal(calls, 3);
    assert.equal((await executePrimaryPrediction({ ...input, videoPaused: false })).kind, 'wait');
});

test('paused temporal video waits for playback instead of cancelling inference', async () => {
    const { executePrimaryPrediction } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-prediction.js'
    );
    const { createSession } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js'
    );
    const outcome = await executePrimaryPrediction({
        session: createSession('fixture', 'video'),
        source: 'video',
        canvas: { width: 100, height: 100 },
        videoTime: 0,
        videoPaused: true,
        clock: () => 0,
        isCurrent: () => true,
        mode: 'free',
        objective: '',
        engine: { name: 'Temporal fixture' },
        spec: { name: 'Temporal fixture', kind: 'saliency', clipFrames: 4, clipFps: 10 },
        optionsFor: () => ({}),
        regions: [],
    });
    assert.equal(outcome.kind, 'wait');
});

test('offline video scanpath renews the path from a new input frame and retains media-relative provenance', async () => {
    const { analyzeVideo, compatibleAnalysis } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js'
    );
    const spec = { kind: 'scanpath' },
        frames = [];
    const job = {
        run: createRun({
            name: 'Frame path',
            kind: 'scanpath',
            spec,
            sampling: 'video-frame-sequence-v1',
        }),
        backend: () => 'fixture',
        infer: async (canvas) => {
            frames.push(canvas.time);
            return {
                scanpath: [
                    { x: 0.1, y: 0.2, duration: 250 },
                    { x: 0.8, y: 0.4, duration: 250 },
                ],
            };
        },
    };
    assert.ok(compatibleAnalysis(spec, 'video', 'offline'));
    assert.ok(compatibleAnalysis(spec, 'video', 'live'));
    assert.equal(compatibleAnalysis({ ...spec, audioInput: 'pcm' }, 'video', 'offline'), false);
    const result = await analyzeVideo(
        { mediaStartMs: 200 },
        [job],
        async (time) => ({ width: 10, height: 20, time }),
        1000,
    );
    assert.deepEqual(frames, [0, 500]);
    assert.deepEqual(
        result.events.map((p) => p.timestamp),
        [200, 450, 700, 950],
    );
    assert.deepEqual(
        result.events.map((p) => p.sourceFrameTimeMs),
        [0, 0, 500, 500],
    );
});

async function waitFor(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(predicate(), 'Observer did not reach the expected state');
}

test('live video observers discard an in-flight result on seek and continue on the new frame', async () => {
    const { LiveObservers } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js'
    );
    let release;
    const predictions = [],
        job = {
            run: createRun({ name: 'Frame scanpath', spec: { kind: 'scanpath' } }),
            backend: () => 'fixture',
            infer: () =>
                new Promise((resolve) => {
                    release = resolve;
                }),
        };
    const observers = new LiveObservers([job], (_job, p) => predictions.push(p.point));
    const offer = (scope, time, frameId) =>
        observers.offer({ scope, time, dynamic: true, frameId, sourceFrameTimeMs: time }, () => ({
            width: 10,
            height: 20,
        }));
    const flush = () => waitFor(() => !observers.jobs[0].busy);
    offer('video:0', 0, 1);
    observers.invalidate();
    release({ scanpath: [{ x: 0.1, y: 0.1, duration: 100 }] });
    await flush();
    assert.equal(predictions.length, 0);
    offer('video:1', 500, 2);
    release({ scanpath: [{ x: 0.8, y: 0.8, duration: 100 }] });
    await flush();
    assert.deepEqual(
        predictions.map((p) => [p.timestamp, p.sourceFrameTimeMs]),
        [[500, 500]],
    );
    offer('video:1', 700, 3);
    release({ scanpath: [{ x: 0.2, y: 0.2, duration: 100 }] });
    await flush();
    assert.deepEqual(
        predictions.map((p) => [p.timestamp, p.sourceFrameTimeMs]),
        [
            [500, 500],
            [700, 700],
        ],
    );
    observers.stop();
});

test('observer acknowledgement blocks new inference and cached paths preserve the original sample', async () => {
    const { LiveObservers } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js'
    );
    const flush = () => waitFor(() => !live.jobs[0].busy);
    let calls = 0,
        release,
        guard;
    const seen = [];
    const job = {
        run: createRun({ name: 'Sequence', spec: { kind: 'scanpath' } }),
        backend: () => 'fixture',
        infer: async () => {
            calls++;
            return {
                scanpath: [
                    { x: 0.1, y: 0.2, duration: 100 },
                    { x: 0.3, y: 0.4, duration: 100 },
                ],
            };
        },
    };
    const live = new LiveObservers([job], async (_job, p, input, isCurrent) => {
        seen.push([p.point.timestamp, input.frameId, input.timeMs]);
        guard = isCurrent;
        await new Promise((resolve) => {
            release = resolve;
        });
    });
    function offer(time, frameId) {
        live.offer({ scope: 'capture', time, dynamic: true, frameId }, () => ({
            width: 10,
            height: 20,
        }));
    }
    offer(0, 1);
    await waitFor(() => seen.length === 1);
    assert.equal(calls, 1);
    assert.equal(live.completed, 0);
    offer(150, 2);
    assert.equal(live.skipped, 1);
    release();
    await flush();
    assert.equal(live.completed, 1);
    offer(300, 3);
    await waitFor(() => seen.length === 2);
    assert.deepEqual(seen, [
        [0, 1, 0],
        [300, 1, 0],
    ]);
    assert.equal(calls, 1);
    live.invalidate();
    assert.equal(guard(), false);
    release();
    await flush();
    assert.equal(live.completed, 1);
    live.stop();
});
