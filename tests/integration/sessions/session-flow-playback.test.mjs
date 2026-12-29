// tests/integration/sessions/session-flow-playback.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { runSessionPlaybackFlow } from '../../../app/src/flows/explore.js';
import { setFeedbackRoute, setOutputRoute } from '../../../app/src/flows/graph.js';
import {
    retainSessionRun,
    runSessionFlow,
    supportsSessionPlayback,
} from '../../../app/src/flows/session-context.js';
import {
    composeSourceCollection,
    sourceCollection,
    sourceInstanceKey,
} from '../../../app/src/session/source-collection.js';
import { sourcePosition } from '../../../app/src/session/source-time.js';
import { FrameUnavailableError } from '../../../app/src/viewers/frame-input.js';
import { registerFrameProvider } from '../../../app/src/viewers/frame-providers.js';
import { routedPredictionLayers } from '../../../app/src/viewers/predictions.js';
import { SessionClock } from '../../../app/src/viewers/session-clock.js';

const file = (name, mime, value = 'same') => ({
    name,
    mime,
    blob: new Blob([value], { type: mime }),
});
const node = (id, type, settings = {}) => ({ id, type, version: 1, x: 0, y: 0, settings });
const edge = (id, from, out, to, input) => ({ id, from, out, to, in: input });
const signal = () => new AbortController().signal;
function graph(registry, onMeasure = () => {}, invalidRoute = false) {
    registry.register({
        id: 'test.compare',
        name: 'Compare',
        category: 'Test',
        version: 1,
        inputs: [
            { id: 'left', type: 'asset' },
            { id: 'right', type: 'asset' },
        ],
        outputs: [
            { id: 'a', type: 'viewer.annotations' },
            { id: 'b', type: 'viewer.annotations' },
            { id: 'count', type: 'number' },
            { id: 'raw', type: 'asset' },
        ],
        defaults: {},
        validateSettings: () => true,
        async execute(i) {
            const [a, b] = await Promise.all([
                hashBlob(i.left.value.blob),
                hashBlob(i.right.value.blob),
            ]);
            onMeasure();
            const annotation = (sourceHash) => ({
                type: 'viewer.annotations',
                value: {
                    sourceHash,
                    annotations: [
                        { label: 'Point', geometry: { type: 'point', points: [[0.25, 0.75]] } },
                    ],
                },
            });
            return {
                a: annotation(invalidRoute ? b : a),
                b: annotation(b),
                count: { type: 'number', value: 1 },
                raw: i.left,
            };
        },
    });
    let g = {
        schemaVersion: 1,
        id: 'test-flow',
        name: 'Test flow',
        nodes: [
            node('left', 'input.bound-frame', { slot: 'left' }),
            node('right', 'input.bound-frame', { slot: 'right' }),
            node('compare', 'test.compare'),
            node('previous', 'input.previous-number', { slot: 'total', initial: 0 }),
            node('sum', 'math.add'),
        ],
        edges: [
            edge('l', 'left', 'asset', 'compare', 'left'),
            edge('r', 'right', 'asset', 'compare', 'right'),
            edge('a', 'compare', 'count', 'sum', 'a'),
            edge('b', 'previous', 'number', 'sum', 'b'),
        ],
    };
    for (const [port, slot] of [
        ['a', 'left'],
        ['b', 'right'],
    ])
        g = setOutputRoute(g, registry, 'compare', port, slot);
    return setFeedbackRoute(g, registry, 'total', { node: 'sum', port: 'sum' });
}
async function fixture({ offset = 500, change, continuous = true } = {}) {
    const root = await composeSourceCollection([
        {
            sample: file('a.webm', 'video/webm'),
            timeMapping: { sessionStartMs: 0, sourceStartMs: 1000, sourceEndMs: 6000 },
        },
        {
            sample: file('b.webm', 'video/webm'),
            timeMapping: { sessionStartMs: offset, sourceStartMs: 200, sourceEndMs: 5200 },
        },
    ]);
    const [a, b] = sourceCollection(root).sources;
    let now = 0;
    const clock = new SessionClock(() => now);
    clock.configurePlayback(5000 + offset);
    const captures = [];
    const frame = (entry, value) => ({
        source: entry.sample,
        continuous,
        async capture(signal, mode) {
            const timeMs = sourcePosition(
                entry.ref.timeMapping,
                clock.snapshot.positionMs,
            ).positionMs;
            captures.push([entry.sample.name, mode, clock.snapshot.playing, timeMs]);
            const input = file('frame.png', 'image/png', value);
            const result = {
                source: entry.sample,
                input,
                sourceHash: entry.ref.hash,
                frameHash: await hashBlob(input.blob),
                timeMs,
                width: 20,
                height: 10,
            };
            return change ? await change(entry, result, signal) : result;
        },
    });
    const frames = frame(a, 'first'),
        release = registerFrameProvider(frame(b, 'second'));
    return {
        root,
        a,
        b,
        clock,
        captures,
        release,
        host: { sample: root, frames, clock },
        bindings: new Map([
            ['left', sourceInstanceKey(a.sample)],
            ['right', sourceInstanceKey(b.sample)],
        ]),
        advance(ms) {
            now += ms;
            clock.tick();
        },
        finish() {
            now += 10000;
            clock.tick();
        },
    };
}
test('session clock revisions distinguish natural progression, pause and same-time seeks', () => {
    let now = 0;
    const clock = new SessionClock(() => now);
    clock.configurePlayback(1000);
    const r = clock.snapshot.revision;
    clock.startPlayback();
    now = 200;
    clock.tick();
    clock.pausePlayback();
    clock.startPlayback();
    assert.equal(clock.snapshot.revision, r);
    clock.seekPlayback(clock.snapshot.positionMs);
    assert.equal(clock.snapshot.revision, r + 1);
    clock.reset();
    assert.equal(clock.snapshot.revision, r + 2);
});
test('continuous aligned frame sets skip gaps, retain routed provenance and advance feedback once per accepted sample', async () => {
    const f = await fixture(),
        registry = createNodeRegistry(),
        g = graph(registry, () => f.advance(100));
    const samples = [],
        skips = [];
    f.clock.startPlayback();
    try {
        assert(supportsSessionPlayback(g, registry));
        await runSessionPlaybackFlow({
            flow: g,
            registry,
            host: f.host,
            bindings: f.bindings,
            intervalMs: 250,
            signal: signal(),
            onSkip(time, reason) {
                skips.push([time, reason]);
                f.advance(1000);
            },
            onSample(value) {
                samples.push(value);
                if (samples.length === 2) f.finish();
                else f.advance(500);
            },
        });
        assert.equal(skips.length, 1);
        assert.match(skips[0][1], /coverage/);
        assert.deepEqual(
            samples.map((s) => [
                s.sequence,
                s.run.feedback.index,
                s.run.outputs.get('sum').sum.value,
                s.omitted,
            ]),
            [
                [0, 0, 1, 1],
                [1, 1, 2, 1],
            ],
        );
        assert.deepEqual(
            samples[0].run.inputProvenance.map((p) => [p.sessionTimeMs, p.sourceTimeMs]),
            [
                [1000, 2000],
                [1000, 700],
            ],
        );
        assert.equal(samples[0].run.outputs.has('left'), false);
        assert.equal(samples[0].run.outputs.get('compare').raw, undefined);
        const routed = await routedPredictionLayers(samples[0].run, registry, f.root);
        assert.deepEqual(
            routed.map((r) => [r.source.name, r.layer.annotations[0].timeMs]),
            [
                ['a.webm', 2000],
                ['b.webm', 700],
            ],
        );
        assert(f.captures.every((c) => c[1] === 'playback' && c[2]));
    } finally {
        f.release();
    }
});
test('seek during contextual inference discards pending feedback and restarts at initial state', async () => {
    const f = await fixture({ offset: 0 }),
        registry = createNodeRegistry();
    let calls = 0;
    const g = graph(registry, () => {
        if (++calls === 3) f.clock.seekPlayback(500);
    });
    const samples = [];
    f.clock.startPlayback();
    try {
        await runSessionPlaybackFlow({
            flow: g,
            registry,
            host: f.host,
            bindings: f.bindings,
            intervalMs: 250,
            signal: signal(),
            onSample(s) {
                samples.push([
                    s.sequence,
                    s.run.feedback.index,
                    s.run.outputs.get('sum').sum.value,
                ]);
                if (samples.length === 4) f.finish();
                else f.advance(500);
            },
        });
        assert.deepEqual(samples, [
            [0, 0, 1],
            [1, 1, 2],
            [2, 0, 1],
            [3, 1, 2],
        ]);
        assert.equal(calls, 5);
    } finally {
        f.release();
    }
});
test('skipped frame sets wait for other provider calls to settle before starting another tick', async () => {
    let settled = false,
        attempt = 0;
    const f = await fixture({
            offset: 0,
            async change(entry, result) {
                if (entry.sample.name === 'a.webm' && attempt++ === 0)
                    throw new FrameUnavailableError('Decoder warming up');
                if (entry.sample.name === 'b.webm') {
                    await new Promise((r) => setTimeout(r, 20));
                    settled = true;
                }
                return result;
            },
        }),
        registry = createNodeRegistry(),
        g = graph(registry);
    f.clock.startPlayback();
    let skips = 0;
    try {
        await runSessionPlaybackFlow({
            flow: g,
            registry,
            host: f.host,
            bindings: f.bindings,
            intervalMs: 250,
            signal: signal(),
            onSkip() {
                assert(settled);
                skips++;
                f.advance(500);
            },
            onSample(s) {
                assert.equal(s.run.feedback.index, 0);
                f.finish();
            },
        });
        assert.equal(skips, 1);
    } finally {
        f.release();
    }
});
test('noncontinuous decoders, corrupted frame checksums and incorrect routing fail explicitly before publication', async () => {
    for (const options of [
        { continuous: false },
        { change: (_entry, r) => ({ ...r, frameHash: '0'.repeat(64) }) },
        {},
    ]) {
        const f = await fixture({ ...options, offset: 0 }),
            registry = createNodeRegistry(),
            g = graph(registry, () => {}, Object.keys(options).length === 0);
        f.clock.startPlayback();
        try {
            await assert.rejects(
                runSessionPlaybackFlow({
                    flow: g,
                    registry,
                    host: f.host,
                    bindings: f.bindings,
                    intervalMs: 250,
                    signal: signal(),
                    onSample() {
                        assert.fail('Invalid frame set published');
                    },
                }),
                /support playback|checksum mismatch|source hash|source.*match|contract/,
            );
        } finally {
            f.release();
        }
    }
});
test('bounded session snapshots keep terminal JSON and original routing receipt while omitting transient values', async () => {
    const f = await fixture({ offset: 0 }),
        registry = createNodeRegistry(),
        g = graph(registry);
    try {
        const run = await runSessionFlow(g, registry, f.host, f.bindings, signal());
        const retained = retainSessionRun(run, registry);
        assert.equal(retained.omitted, 1);
        assert(retained.run.outputs.get('sum').sum);
        assert.equal(retained.run.outputs.get('compare').raw, undefined);
        assert.equal((await routedPredictionLayers(retained.run, registry, f.root)).length, 2);
        run.outputs.get('compare').a.value.annotations[0].label = 'changed';
        assert.equal(retained.run.outputs.get('compare').a.value.annotations[0].label, 'Point');
    } finally {
        f.release();
    }
});

test('local run clock stays idle until execution, freezes at stop and resets on the next run', () => {
    let now = 100;
    const clock = new SessionClock(() => now);
    now += 30000;
    clock.tick();
    assert.equal(clock.elapsed(), 0);
    clock.connect();
    now += 1200;
    clock.tick();
    assert.equal(clock.elapsed(), 1200);
    clock.pauseLive();
    now += 10000;
    clock.tick();
    assert.equal(clock.snapshot.durationMs, 1200);
    assert.equal(clock.elapsed(), 1200);
    clock.connect();
    assert.equal(clock.elapsed(), 0);
    assert.equal(clock.beginRecording(), 0);
    now += 400;
    clock.endRecording();
    clock.pauseLive();
    assert.equal(clock.elapsed(), 400);
});
