// tests/integration/platform/domain-resource-ownership.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { flowRevisionHash } from '../../../app/src/flows/execution.js';
import { prepareModelResource, restoreModelResource } from '../../../app/src/models/store.js';
import { createRun } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js';
import { LiveAnalysis } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/live-analysis.js';
import {
    readContentResources,
    replaceContentOwner,
} from '../../../app/src/storage/content-resources.js';
import {
    prepareChunkResource,
    restoreChunkResource,
} from '../../../app/src/streaming/journal-store.js';

const blob = new Blob(['immutable payload'], { type: 'application/octet-stream' });
const hash = await hashBlob(blob);
const flow = { schemaVersion: 1, id: 'graph', name: 'Graph', nodes: [], edges: [] };
const model = {
    definition: {
        schemaVersion: 1,
        id: 'model',
        version: 1,
        name: 'Model',
        formats: [],
        flow,
        graphHash: hash,
    },
    graph: blob,
    graphName: 'graph.onnx',
};

test('model snapshots pin bytes, isolate accounts and reject inline models', async () => {
    const first = await prepareModelResource('a', model),
        second = await prepareModelResource('a', {
            ...model,
            definition: { ...model.definition, version: 2 },
        }),
        other = await prepareModelResource('b', model);
    assert.equal(first.row.graphResource, second.row.graphResource);
    assert.notEqual(first.row.graphResource, other.row.graphResource);
    assert.equal(first.row.model.graph, undefined);
    assert.equal(
        await restoreModelResource(first.row, first.content).graph.text(),
        'immutable payload',
    );
    assert.throws(
        () => restoreModelResource({ account: 'a', key: 'legacy', model }, new Map()),
        /inline/,
    );
    assert.throws(() => restoreModelResource(first.row, other.content), /missing/i);
    assert.throws(
        () => restoreModelResource({ ...first.row, account: 'b' }, first.content),
        /mismatched/,
    );
    await assert.rejects(
        prepareModelResource('a', { ...model, graph: new Blob(['tampered']) }),
        /checksum/,
    );
    await assert.rejects(prepareModelResource('a', { ...model, graph: undefined }), /unavailable/);
    const mutable = structuredClone(model),
        pending = prepareModelResource('a', mutable);
    mutable.definition.name = 'Changed';
    assert.equal((await pending).row.model.definition.name, 'Model');
});

test('journal snapshots deduplicate identical chunks without losing sequence or source position', async () => {
    const chunk = {
        trackId: 'track',
        sequence: 0,
        startMs: 0,
        endMs: 1,
        sourceTimeMs: 100,
        hash,
        blob,
    };
    const a = await prepareChunkResource('["a","p"]', 'one', chunk),
        b = await prepareChunkResource('["a","p"]', 'two', {
            ...chunk,
            sequence: 1,
            sourceTimeMs: 200,
        }),
        c = await prepareChunkResource('["b","p"]', 'one', chunk);
    assert.equal(a.row.resource, b.row.resource);
    assert.notEqual(a.row.resource, c.row.resource);
    assert.equal(a.row.blob, undefined);
    const restored = restoreChunkResource(b.row, b.content);
    assert.equal(restored.sequence, 1);
    assert.equal(restored.sourceTimeMs, 200);
    assert.equal(await restored.blob.text(), 'immutable payload');
    assert.throws(
        () => restoreChunkResource({ ...chunk, scope: 'scope', id: 'legacy' }, new Map()),
        /missing/i,
    );
    assert.throws(() => restoreChunkResource(a.row, c.content), /missing/i);
    await assert.rejects(
        prepareChunkResource('["a","p"]', 'one', { ...chunk, hash: '0'.repeat(64) }),
        /checksum/,
    );
});

test('shared ownership counts logical owners once and releases only the final reference', async () => {
    const rows = new Map(),
        store = {
            get(key) {
                const request = {};
                queueMicrotask(() => {
                    request.result = rows.get(key);
                    request.onsuccess();
                });
                return request;
            },
            put(row) {
                rows.set(row.key, row);
            },
            delete(key) {
                rows.delete(key);
            },
        };
    const change = (before, after) =>
        new Promise((resolve, reject) =>
            replaceContentOwner(store, before, after, resolve, reject),
        );
    const read = (keys) =>
        new Promise((resolve, reject) => readContentResources(store, keys, resolve, reject));
    const content = new Map([['key', blob]]);
    await change([], content);
    await change([], content);
    await change(['key', 'key'], content);
    assert.equal(rows.get('key').owners, 2);
    await change(['key'], new Map());
    assert.equal(rows.get('key').owners, 1);
    assert.equal((await read(['key', 'key'])).size, 1);
    await change(['key'], new Map());
    assert.equal(rows.size, 0);
    await assert.rejects(read(['key']), /Missing/);
    await assert.rejects(change(['key'], new Map()), /Missing/);
});

test('graph revision hashing preserves existing archive and checkpoint digests', async () => {
    assert.equal(await flowRevisionHash(flow), await hashBlob(new Blob([JSON.stringify(flow)])));
    assert.notEqual(
        await flowRevisionHash(flow),
        await flowRevisionHash({ ...flow, name: 'New revision' }),
    );
});

test('observer sample scheduling belongs to the active worker lifecycle', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const live = new LiveAnalysis();
    let samples = 0,
        disposed = 0,
        current = true,
        errors = 0;
    const options = {
        keys: ['model'],
        createJob: async () => ({
            run: createRun({ name: 'model', kind: 'heuristic' }),
            infer: async () => null,
            backend: () => 'CPU',
            dispose: () => disposed++,
        }),
        isCurrent: () => current,
        onPrediction: () => {},
        onError: () => {},
        sample: () => {
            samples++;
            return undefined;
        },
        onSampleError: () => errors++,
        intervalMs: 50,
    };
    await live.start(options);
    t.mock.timers.tick(50);
    assert.equal(samples, 1);
    live.stop();
    t.mock.timers.tick(100);
    assert.equal(samples, 1);
    assert.equal(disposed, 1);
    await live.start(options);
    current = false;
    t.mock.timers.tick(50);
    assert.equal(live.busy, false);
    assert.equal(disposed, 2);
    current = true;
    await live.start({
        ...options,
        sample: () => {
            throw Error('source failed');
        },
    });
    t.mock.timers.tick(50);
    assert.equal(errors, 1);
    assert.equal(live.busy, false);
    assert.equal(disposed, 3);
});

test('bound execution keeps its original resource selections after the caller edits bindings', async () => {
    const { boundExecution } = await import('../../../app/src/execution/flow-bindings.js');
    const graphs = new Map([['model', blob]]),
        remote = new Map([['service', { id: 'first' }]]);
    const runtime = boundExecution(
        { graphs, remote },
        {
            async browser(_slot, graph) {
                return { sha256: await hashBlob(graph) };
            },
            async chelys(service) {
                return service.id;
            },
        },
    );
    graphs.set('model', new Blob(['another version']));
    remote.set('service', { id: 'second' });
    assert.equal(
        (await runtime.browser('model', {}, 'wasm', new AbortController().signal)).sha256,
        hash,
    );
    assert.equal(await runtime.chelys('service', {}, new AbortController().signal), 'first');
});

test('shared polling never overlaps an outstanding iteration after restart and ignores obsolete failures', async (t) => {
    const { PollLoop } = await import('../../../app/src/streaming/scheduler.js');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const loop = new PollLoop();
    let reject,
        starts = 0,
        errors = 0;
    loop.start(
        50,
        () => {
            starts++;
            return new Promise((_resolve, fail) => {
                reject = fail;
            });
        },
        () => errors++,
    );
    t.mock.timers.tick(50);
    assert.equal(starts, 1);
    loop.stop();
    loop.start(
        50,
        () => {
            starts++;
        },
        () => errors++,
    );
    t.mock.timers.tick(100);
    assert.equal(starts, 1);
    reject(Error('obsolete'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(errors, 0);
    t.mock.timers.tick(50);
    assert.equal(starts, 2);
    loop.stop();
    t.mock.timers.tick(100);
    assert.equal(starts, 2);
    loop.start(
        50,
        () => {
            throw Error('current');
        },
        () => errors++,
    );
    t.mock.timers.tick(50);
    assert.equal(errors, 1);
    t.mock.timers.tick(100);
    assert.equal(errors, 1);
});

test('workflow bindings own model bytes independently and restore only their exact account, project and graph revision', async () => {
    const { prepareWorkflowBindings, restoreWorkflowBindings, workflowBindingResources } =
        await import('../../../app/src/models/workflow-bindings.js');
    const { modelStarter } = await import('../../../app/src/models/starters.js');
    const flow = modelStarter('tensor').flow,
        slot = flow.nodes.find((node) => node.type === 'model.onnx').settings.slot;
    const scope = { account: 'a', projectId: 'project', workflowKey: 'workflow' },
        file = new File([blob], 'graph.onnx', { type: blob.type });
    const prepared = await prepareWorkflowBindings(scope, flow, {
        files: new Map([[slot, file]]),
        serviceIds: new Map(),
    });
    const library = await prepareModelResource('a', model);
    assert.equal(workflowBindingResources(prepared.row)[0], library.row.graphResource);
    const restored = await restoreWorkflowBindings(prepared.row, prepared.content, scope, flow);
    assert.equal(restored.files.get(slot).name, 'graph.onnx');
    assert.equal(await hashBlob(restored.files.get(slot)), hash);
    assert.equal(
        (
            await restoreWorkflowBindings(prepared.row, prepared.content, scope, {
                ...flow,
                name: 'Changed',
            })
        ).files.size,
        0,
    );
    await assert.rejects(
        restoreWorkflowBindings(
            prepared.row,
            prepared.content,
            { ...scope, projectId: 'other' },
            flow,
        ),
        /scope/,
    );
    await assert.rejects(
        restoreWorkflowBindings(
            prepared.row,
            new Map([[library.row.graphResource, new Blob(['wrong'], { type: blob.type })]]),
            scope,
            flow,
        ),
        /corrupt/,
    );
    await assert.rejects(
        prepareWorkflowBindings(scope, flow, {
            files: new Map([['unknown', file]]),
            serviceIds: new Map(),
        }),
        /Invalid workflow/,
    );
});

test('workflow binding cleanup scopes keys and releases only removed flows in the same saved collection', async () => {
    const { workflowBindingKey, scopedWorkflowBindingKeys } = await import(
        '../../../app/src/models/workflow-bindings.js'
    );
    const { workflowKey, removedWorkflowKeys } = await import('../../../app/src/flows/library.js');
    const scope = { account: 'a', projectId: 'p' },
        collection = {
            schemaVersion: 1,
            id: 'collection',
            version: 1,
            name: 'Collection',
            description: '',
            flows: [flow, { ...flow, id: 'other' }],
        };
    const first = workflowKey(collection, flow.id),
        second = workflowKey(collection, 'other'),
        keys = [first, second].map((workflowKey) => workflowBindingKey({ ...scope, workflowKey }));
    keys.push(
        workflowBindingKey({ ...scope, account: 'b', workflowKey: first }),
        workflowBindingKey({ ...scope, projectId: 'other', workflowKey: second }),
        'invalid',
    );
    assert.deepEqual(scopedWorkflowBindingKeys(keys, scope), [first, second].sort());
    assert.deepEqual(removedWorkflowKeys(collection, { ...collection, flows: [flow] }), [second]);
    assert.deepEqual(removedWorkflowKeys(collection, { ...collection, id: 'new', flows: [] }), []);
    assert.deepEqual(removedWorkflowKeys(collection, { ...collection, version: 2, flows: [] }), []);
    assert.deepEqual(
        removedWorkflowKeys(collection, {
            ...collection,
            flows: [{ ...flow, name: 'edited' }, collection.flows[1]],
        }),
        [],
    );
});

test('model, session and capture/analysis journals resolve to one account-owned content key', async () => {
    const { prepareSessionResources } = await import(
        '../../../app/src/session/resource-snapshot.js'
    );
    const { scientificAccount, scientificScope } = await import(
        '../../../app/src/storage/scientific-database.js'
    );
    const a = scientificAccount('a'),
        prepared = await prepareModelResource(a, model);
    const session = {
        id: 'session',
        name: 'Session',
        kind: 'video',
        createdAt: new Date().toISOString(),
        media: blob,
    };
    const row = await prepareSessionResources(session, a),
        other = await prepareSessionResources(session, scientificAccount('b'));
    const chunk = { trackId: 'track', sequence: 0, startMs: 0, endMs: 1, hash, blob };
    const capture = await prepareChunkResource(scientificScope('a', 'p'), 'capture', chunk),
        analysis = await prepareChunkResource(
            JSON.stringify(['a', 'other', 'analysis']),
            'analysis',
            chunk,
        );
    assert.equal(prepared.row.graphResource, row.row.resourceReferences.media);
    assert.equal(capture.row.resource, analysis.row.resource);
    assert.equal(capture.row.resource, prepared.row.graphResource);
    assert.notEqual(other.row.resourceReferences.media, capture.row.resource);
});

test('local dataset resources share account-owned content keys with model and journal resources', async () => {
    const { prepareDatasetAsset } = await import('../../../app/src/datasets/store.js');
    const { scientificAccount } = await import('../../../app/src/storage/scientific-database.js');
    const first = await prepareDatasetAsset('a', 'p', blob, 'sample'),
        otherProject = await prepareDatasetAsset('a', 'other', blob, 'different name'),
        otherAccount = await prepareDatasetAsset('b', 'p', blob, 'sample');
    const modelResource = await prepareModelResource(scientificAccount('a'), model);
    assert.equal(first.row.resource, modelResource.row.graphResource);
    assert.equal(first.row.resource, otherProject.row.resource);
    assert.notEqual(first.row.scope, otherProject.row.scope);
    assert.notEqual(first.row.resource, otherAccount.row.resource);
    const untyped = await prepareDatasetAsset('a', 'p', new Blob(['plain']), 'untyped');
    assert.equal(untyped.payload.type, 'application/octet-stream');
    assert.equal(untyped.asset.mime, untyped.payload.type);
    assert.equal(untyped.asset.hash, await hashBlob(untyped.payload));
});

test('staged dataset cleanup protects referenced, recent, and undated assets', async () => {
    const { collectibleDatasetAsset, DATASET_ASSET_GRACE_MS } = await import(
        '../../../app/src/datasets/store.js'
    );
    const now = DATASET_ASSET_GRACE_MS * 2,
        old = { hash: 'old', stagedAt: 0 };
    assert.equal(collectibleDatasetAsset(old, new Set(), now), true);
    assert.equal(collectibleDatasetAsset(old, new Set(['old']), now), false);
    assert.equal(collectibleDatasetAsset({ ...old, stagedAt: now - 1 }, new Set(), now), false);
    assert.equal(collectibleDatasetAsset({ hash: 'old' }, new Set(), now), false);
    assert.equal(collectibleDatasetAsset({ ...old, stagedAt: -1 }, new Set(), now), false);
});
