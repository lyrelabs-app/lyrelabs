// tests/integration/workspace/explore-pipelines.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { boundExecution, resolveFlowBindings } from '../../../app/src/execution/flow-bindings.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { runPlaybackFlow } from '../../../app/src/flows/explore.js';
import { parseFlow } from '../../../app/src/flows/graph.js';
import { workflowEntries } from '../../../app/src/flows/library.js';
import {
    eligibleSourceFlow,
    runSourceFlow,
    sourceModes,
} from '../../../app/src/flows/source-run.js';
import { browserModelRecipe, sequenceFileRecipe } from '../../../app/src/recipes/catalogue.js';
import { workflowProcessor } from '../../../app/src/streaming/workflow.js';
import { samplePlayback } from '../../../app/src/viewers/playback-sampling.js';

const asset = (name, mime, content) => ({ name, mime, blob: new Blob([content], { type: mime }) });
const signal = () => new AbortController().signal;
const registry = createNodeRegistry();
const cfg = (enabled) => ({ enabled, custom: [], additions: {} });

test('genomics workflow uses the same source execution contract as any other project flow', async () => {
    const flow = sequenceFileRecipe.flows[0],
        text = asset('sequence.txt', 'text/plain', 'ACGTGC');
    assert(eligibleSourceFlow(flow, registry));
    assert.deepEqual(sourceModes(flow, text), ['asset']);
    assert.deepEqual(sourceModes(flow, asset('x.png', 'image/png', 'x')), []);
    const result = await runSourceFlow(flow, registry, text, null, 'asset', signal());
    const values = Object.values(result.run.outputs.get('length'));
    assert.equal(values[0].value, 6);
    assert.deepEqual(parseFlow(JSON.stringify(flow), registry).inputFormats, ['text']);
    assert.throws(
        () => parseFlow(JSON.stringify({ ...flow, inputFormats: ['imaginary'] }), registry),
        /format/i,
    );
    await assert.rejects(
        runSourceFlow(flow, registry, asset('x.png', 'image/png', 'x'), null, 'asset', signal()),
        /format/,
    );
});

test('scoped workflows have collection-qualified identity and local edits supersede installed collection', () => {
    const enabled = cfg(['sequence']);
    assert(workflowEntries(enabled).some((e) => e.recipe.id === sequenceFileRecipe.id));
    assert(!workflowEntries(cfg([])).some((e) => e.recipe.id === sequenceFileRecipe.id));
    const local = { ...sequenceFileRecipe, name: 'Edited local collection' };
    const matches = workflowEntries(enabled, local).filter((e) => e.recipe.id === local.id);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].recipe.name, local.name);
    const separate = { ...local, id: 'test.collection' };
    const both = workflowEntries(enabled, separate).filter((e) => e.flow.id === local.flows[0].id);
    assert.equal(new Set(both.map((e) => e.key)).size, both.length);
    assert(both.length >= 2);
});

test('custom frame pipeline retains non-annotation outputs using the shared playback scheduler', async () => {
    const r = createNodeRegistry();
    r.register({
        id: 'test.measure',
        version: 1,
        name: 'Measure',
        category: 'Test',
        inputs: [{ id: 'asset', type: 'asset' }],
        outputs: [{ id: 'number', type: 'number' }],
        defaults: {},
        validateSettings: () => true,
        execute: (inputs) => ({ number: { type: 'number', value: inputs.asset.value.blob.size } }),
    });
    const flow = {
        schemaVersion: 1,
        id: 'measure',
        name: 'Measure frame',
        inputFormats: ['image'],
        nodes: [
            { id: 'source', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} },
            { id: 'measure', type: 'test.measure', version: 1, x: 0, y: 0, settings: {} },
        ],
        edges: [{ id: 'edge', from: 'source', out: 'asset', to: 'measure', in: 'asset' }],
    };
    const source = asset('movie.webm', 'video/webm', 'movie'),
        input = asset('frame.png', 'image/png', 'frame');
    const frame = {
        source,
        input,
        sourceHash: await hashBlob(source.blob),
        frameHash: await hashBlob(input.blob),
        timeMs: 500,
        width: 10,
        height: 10,
    };
    let ended = false;
    const frames = {
        source,
        capture: async () => frame,
        playback: {
            position: () => ({ timeMs: 500, playing: !ended, ended, revision: 0 }),
            capture: async () => frame,
            inspect() {},
        },
    };
    assert.deepEqual(sourceModes(flow, source, frames), ['frame', 'playback']);
    assert.equal((await runSourceFlow(flow, r, source, frames, 'frame', signal())).frame, frame);
    const samples = [];
    await runPlaybackFlow({
        flow,
        registry: r,
        source,
        frames,
        intervalMs: 250,
        signal: signal(),
        onSample(sample) {
            samples.push(sample);
            ended = true;
        },
    });
    assert.equal(samples.length, 1);
    assert.equal(samples[0].layers[0].artifact.value, 5);
    assert.deepEqual(samples[0].layers[0].annotations, []);
});

test('shared playback scheduler discards a result completed after seeking', async () => {
    let revision = 0,
        ended = false,
        attempt = 0;
    const samples = [];
    await samplePlayback({
        playback: {
            position: () => ({ timeMs: revision * 1000, playing: !ended, ended, revision }),
            capture() {},
            inspect() {},
        },
        intervalMs: 250,
        signal: signal(),
        async process() {
            attempt++;
            if (attempt === 1) revision++;
            return { timeMs: revision * 1000, value: attempt };
        },
        publish(value, sequence) {
            samples.push([value, sequence]);
            ended = true;
        },
    });
    assert.deepEqual(samples, [[2, 0]]);
});

test('multi-model sample graph uses one explicit binding lifecycle in live and finite modes', async () => {
    const flow = structuredClone(browserModelRecipe.flows[0]);
    flow.nodes[0] = { ...flow.nodes[0], type: 'asset.read-text', settings: {} };
    flow.nodes.push(
        { id: 'file', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} },
        {
            ...flow.nodes[2],
            id: 'second',
            settings: { ...flow.nodes[2].settings, slot: 'secondary' },
        },
    );
    flow.edges.push(
        { id: 'file-edge', from: 'file', out: 'asset', to: 'source', in: 'asset' },
        { id: 'second-edge', from: 'tensor', out: 'tensors', to: 'second', in: 'tensors' },
    );
    flow.inputFormats = ['text'];
    const input = asset(
        'tensor.json',
        'application/json',
        '{"input":{"dtype":"float32","shape":[1,2],"data":[1,2]}}',
    );
    const graphA = new Blob(['a']),
        graphB = new Blob(['b']);
    assert.throws(
        () => resolveFlowBindings(flow, new Map([['model', graphA]]), new Map(), []),
        /secondary/,
    );
    const bindings = resolveFlowBindings(
        flow,
        new Map([
            ['model', graphA],
            ['secondary', graphB],
        ]),
        new Map(),
        [],
    );
    const calls = [];
    let disposed = 0,
        opened = 0;
    const models = boundExecution(bindings, {
        async browser(slot, graph, tensors, backend) {
            calls.push([slot, await graph.text()]);
            return { tensors, backend, sha256: 'a'.repeat(64) };
        },
        chelys() {
            throw Error('unexpected');
        },
    });
    assert(eligibleSourceFlow(flow, registry));
    await runSourceFlow(flow, registry, input, null, 'asset', signal(), models);
    const processor = workflowProcessor(flow, registry, ['text'], {
        openRuntime() {
            opened++;
            return {
                models,
                dispose() {
                    disposed++;
                },
            };
        },
    });
    const instance = await processor.open(signal());
    for (let sequence = 0; sequence < 2; sequence++) {
        const result = await instance.process(
            { sourceId: 'test', sequence, timeMs: sequence * 1000, asset: input },
            signal(),
        );
        assert.equal(result.provenance.models.length, 2);
        assert.equal(Object.keys(result.outputs).length, 2);
    }
    instance.dispose();
    assert.equal(opened, 1);
    assert.equal(disposed, 1);
    assert.deepEqual(calls, [
        ['model', 'a'],
        ['secondary', 'b'],
        ['model', 'a'],
        ['secondary', 'b'],
        ['model', 'a'],
        ['secondary', 'b'],
    ]);
});

test('seek during archive persistence keeps historical order without publishing obsolete results or feedback', async () => {
    let revision = 0,
        ended = false;
    const stored = [],
        shown = [],
        commits = [],
        discards = [];
    await samplePlayback({
        playback: {
            position: () => ({ revision, timeMs: revision * 1000, playing: !ended, ended }),
        },
        intervalMs: 250,
        signal: signal(),
        async process(position) {
            return {
                timeMs: position.timeMs,
                value: position.revision,
                commit() {
                    commits.push(position.revision);
                },
                discard() {
                    discards.push(position.revision);
                },
            };
        },
        async persist(value, sequence) {
            stored.push([value, sequence]);
            if (value === 0) revision++;
        },
        publish(value, sequence) {
            shown.push([value, sequence]);
            ended = true;
        },
    });
    assert.deepEqual(stored, [
        [0, 0],
        [1, 1],
    ]);
    assert.deepEqual(shown, [[1, 1]]);
    assert.deepEqual(commits, [1]);
    assert.deepEqual(discards, [0]);
});

test('editing a project flow from Explore preserves processor identity and sibling flows', async () => {
    const { workflowDraftFromInspection, workflowKey } = await import(
        '../../../app/src/flows/library.js'
    );
    const flow = sequenceFileRecipe.flows[0];
    const sibling = { ...flow, id: 'other' };
    const current = { ...sequenceFileRecipe, flows: [flow, sibling] };
    const entry = {
        key: workflowKey(current, flow.id),
        recipe: current,
        flow: { ...flow, name: 'Changed' },
    };
    const edited = workflowDraftFromInspection(current, entry, [], 'copy');
    assert.equal(workflowKey(edited, flow.id), entry.key);
    assert.deepEqual(edited.flows, [entry.flow, sibling]);
    const other = workflowDraftFromInspection(
        current,
        { ...entry, key: 'immutable-model' },
        [],
        'copy',
    );
    assert.equal(other.id, 'copy');
    assert.equal(other.flows.length, 1);
});
