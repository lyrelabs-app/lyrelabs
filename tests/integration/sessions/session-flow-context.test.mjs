// tests/integration/sessions/session-flow-context.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { contextSlots } from '../../../app/src/flows/inputs.js';
import {
    eligibleSessionFlow,
    runSessionFlow,
    SessionInputRegistry,
    sessionBindingsReady,
    sessionFlowMode,
    slotCandidates,
} from '../../../app/src/flows/session-context.js';
import { eligibleSourceFlow } from '../../../app/src/flows/source-run.js';
import { captureLayer } from '../../../app/src/results/layers.js';
import {
    composeSourceCollection,
    sourceCollection,
    sourceInstanceKey,
} from '../../../app/src/session/source-collection.js';
import {
    mountedFrameProvider,
    registerFrameProvider,
} from '../../../app/src/viewers/frame-providers.js';
import { predictionLayers } from '../../../app/src/viewers/predictions.js';
import { SessionClock } from '../../../app/src/viewers/session-clock.js';

const file = (name, mime, value = 'same') => ({
    name,
    mime,
    blob: new Blob([value], { type: mime }),
});
const node = (id, type, settings = {}) => ({ id, type, version: 1, x: 0, y: 0, settings });
const flow = (nodes, edges = []) => ({
    schemaVersion: 1,
    id: 'test-context',
    name: 'Test context',
    nodes,
    edges,
});
const asset = (id, slot, format = 'any') => node(id, 'input.bound-asset', { slot, format });
const frame = (id, slot) => node(id, 'input.bound-frame', { slot });
const signal = () => new AbortController().signal;
const bind = (...pairs) =>
    new Map(pairs.map(([slot, source]) => [slot, sourceInstanceKey(source)]));

async function cameras() {
    const sample = await composeSourceCollection([
        {
            sample: file('one.webm', 'video/webm'),
            timeMapping: { sessionStartMs: 0, sourceStartMs: 1000, sourceEndMs: 4000 },
        },
        {
            sample: file('two.webm', 'video/webm'),
            timeMapping: { sessionStartMs: 1000, sourceStartMs: 300, sourceEndMs: 3300 },
        },
    ]);
    const [a, b] = sourceCollection(sample).sources;
    const clock = new SessionClock();
    clock.configurePlayback(4000);
    clock.seekPlayback(1800);
    return { sample, a, b, clock };
}
function decoder(entry, timeMs, value = 'frame') {
    return {
        source: entry.sample,
        async capture() {
            const input = file('frame.png', 'image/png', value);
            return {
                source: entry.sample,
                input,
                sourceHash: entry.ref.hash,
                frameHash: await hashBlob(input.blob),
                timeMs,
                width: 32,
                height: 24,
            };
        },
    };
}

test('named whole-source slots execute together through the graph and retain individual source identities', async () => {
    const registry = createNodeRegistry();
    const root = await composeSourceCollection([
        { sample: file('a.txt', 'text/plain') },
        { sample: file('b.txt', 'text/plain') },
    ]);
    const [a, b] = sourceCollection(root).sources;
    const graph = flow(
        [
            asset('left', 'left', 'text'),
            asset('right', 'right', 'text'),
            node('read', 'asset.read-text'),
        ],
        [{ id: 'e', from: 'right', out: 'asset', to: 'read', in: 'asset' }],
    );
    assert(eligibleSessionFlow(graph, registry));
    assert(!eligibleSourceFlow(graph, registry));
    assert.equal(sessionFlowMode(graph, registry), 'asset');
    const bindings = bind(['left', a.sample], ['right', b.sample]);
    assert(sessionBindingsReady(graph, registry, root, bindings));
    assert(!sessionBindingsReady(graph, registry, root, new Map()));
    const run = await runSessionFlow(graph, registry, { sample: root }, bindings, signal());
    assert.equal(run.outputs.get('left').asset.value, a.sample);
    assert.equal(run.outputs.get('right').asset.value, b.sample);
    assert.equal(run.outputs.get('read').text.value, 'same');
    assert.deepEqual(
        run.inputProvenance.map((p) => p.instanceId),
        [a.ref.instanceId, b.ref.instanceId],
    );
    assert.equal(run.inputProvenance[0].sourceHash, run.inputProvenance[1].sourceHash);
    assert.throws(
        () => predictionLayers(run, 'mixed', root, a.ref.hash),
        /explicit source ownership/,
    );
    await assert.rejects(
        captureLayer(
            { run, recipe: {}, sample: root, serviceIds: new Map() },
            'read',
            'text',
            {},
            'dataset',
        ),
        /explicit source ownership/,
    );
});

test('slot declarations reject conflicts, missing inputs and invalid typed values', async () => {
    const registry = createNodeRegistry(),
        graph = flow([asset('a', 'shared', 'text'), frame('b', 'shared')]);
    assert.match(validateGraph(graph, registry).errors.join(' '), /Conflicting context slot/);
    assert.equal(eligibleSourceFlow(graph, registry), false);
    assert.equal(eligibleSessionFlow(graph, registry), false);
    const valid = flow([asset('a', 'source', 'text')]);
    await assert.rejects(executeFlow(valid, registry, signal()), /Missing context slot/);
    await assert.rejects(
        executeFlow(valid, registry, signal(), {
            inputs: { 'slot.source': { type: 'text', value: 'wrong' } },
        }),
    );
    assert.equal(
        slotCandidates(contextSlots(valid, registry)[0], file('image.png', 'image/png')).length,
        0,
    );
});

test('trusted typed input providers resolve each provider-source pair once and validate outputs', async () => {
    const registry = createNodeRegistry(),
        providers = new SessionInputRegistry();
    let calls = 0;
    const provider = {
        id: 'source.asset',
        version: 1,
        timed: false,
        supports: () => true,
        async resolve(source) {
            calls++;
            return { artifact: { type: 'asset', value: source } };
        },
    };
    providers.register(provider);
    assert.throws(() => providers.register(provider), /Duplicate/);
    const sample = file('a.txt', 'text/plain'),
        graph = flow([asset('a', 'first'), asset('b', 'second'), asset('c', 'first')]);
    const result = await runSessionFlow(
        graph,
        registry,
        { sample },
        bind(['first', sample], ['second', sample]),
        signal(),
        undefined,
        providers,
    );
    assert.equal(calls, 1);
    assert.equal(result.inputProvenance.length, 2);
    const bad = new SessionInputRegistry();
    bad.register({
        ...provider,
        async resolve() {
            return { artifact: { type: 'text', value: 'invalid' } };
        },
    });
    await assert.rejects(
        runSessionFlow(
            graph,
            registry,
            { sample },
            bind(['first', sample], ['second', sample]),
            signal(),
            undefined,
            bad,
        ),
    );
});

test('two mapped decoders resolve different local positions at one paused session time', async () => {
    const registry = createNodeRegistry(),
        { sample, a, b, clock } = await cameras();
    const graph = flow([frame('a', 'camera-a'), frame('b', 'camera-b')]);
    const bindings = bind(['camera-a', a.sample], ['camera-b', b.sample]),
        frames = decoder(a, 2800, 'one'),
        companion = decoder(b, 1100, 'two');
    const unregister = registerFrameProvider(companion);
    try {
        assert.equal(sessionFlowMode(graph, registry), 'frame');
        const result = await runSessionFlow(
            graph,
            registry,
            { sample, frames, clock },
            bindings,
            signal(),
        );
        assert.deepEqual(
            result.inputProvenance.map((p) => [p.sourceTimeMs, p.sessionTimeMs]),
            [
                [2800, 1800],
                [1100, 1800],
            ],
        );
        assert.notEqual(result.inputProvenance[0].frameHash, result.inputProvenance[1].frameHash);
        assert.equal(result.outputs.get('b').asset.value.name, 'frame.png');
        const dispose = registerFrameProvider(decoder(b, 1100));
        try {
            await assert.rejects(
                runSessionFlow(graph, registry, { sample, frames, clock }, bindings, signal()),
                /Multiple frame decoders/,
            );
        } finally {
            dispose();
        }
    } finally {
        unregister();
    }
    assert.equal(mountedFrameProvider(b.sample), undefined);
    await assert.rejects(
        runSessionFlow(graph, registry, { sample, frames, clock }, bindings, signal()),
        /Open a reference media viewport/,
    );
});

test('frame set rejects playing, out-of-coverage, unaligned, and corrupt decoder responses', async () => {
    const registry = createNodeRegistry(),
        { sample, a, b, clock } = await cameras(),
        graph = flow([frame('b', 'camera')]),
        bindings = bind(['camera', b.sample]);
    const host = { sample, clock, frames: decoder(b, 1100) };
    clock.startPlayback();
    await assert.rejects(runSessionFlow(graph, registry, host, bindings, signal()), /Pause/);
    clock.pausePlayback();
    clock.seekPlayback(500);
    await assert.rejects(runSessionFlow(graph, registry, host, bindings, signal()), /coverage/);
    clock.seekPlayback(1800);
    await assert.rejects(
        runSessionFlow(graph, registry, { ...host, frames: decoder(b, 900) }, bindings, signal()),
        /not aligned/,
    );
    const valid = decoder(b, 1100);
    host.frames = {
        ...valid,
        async capture() {
            return { ...(await valid.capture()), frameHash: '0'.repeat(64) };
        },
    };
    await assert.rejects(runSessionFlow(graph, registry, host, bindings, signal()), /checksum/);
    assert.equal(
        slotCandidates(contextSlots(graph, registry)[0], file('unmapped.webm', 'video/webm'))
            .length,
        0,
    );
    assert.equal(a.ref.hash, b.ref.hash);
});

test('in-flight session execution rejects changed clock and source, and forwards cancellation', async () => {
    const registry = createNodeRegistry(),
        { sample, a, clock } = await cameras(),
        graph = flow([frame('a', 'camera')]),
        bindings = bind(['camera', a.sample]);
    const base = decoder(a, 2800);
    let changed = false;
    await assert.rejects(
        runSessionFlow(
            graph,
            registry,
            {
                sample,
                clock,
                frames: {
                    ...base,
                    async capture() {
                        clock.seekPlayback(1900);
                        return base.capture();
                    },
                },
            },
            bindings,
            signal(),
        ),
        /playhead changed/,
    );
    clock.seekPlayback(1800);
    await assert.rejects(
        runSessionFlow(
            graph,
            registry,
            {
                sample,
                clock,
                current: () => !changed,
                frames: {
                    ...base,
                    async capture() {
                        changed = true;
                        return base.capture();
                    },
                },
            },
            bindings,
            signal(),
        ),
        /source changed/,
    );
    const abort = new AbortController();
    let child;
    await assert.rejects(
        runSessionFlow(
            graph,
            registry,
            {
                sample,
                clock,
                frames: {
                    ...base,
                    async capture(s) {
                        child = s;
                        abort.abort();
                        return base.capture();
                    },
                },
            },
            bindings,
            abort.signal,
        ),
        /abort/i,
    );
    assert(child.aborted);
});
