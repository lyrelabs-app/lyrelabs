// tests/integration/workspace/explore-dataset.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { VIEWER_FIELD } from '../../../app/src/annotations/document.js';
import {
    evaluateCompletion,
    parseCompletionPolicy,
} from '../../../app/src/datasets/completion-policy.js';
import { parseConfig } from '../../../app/src/datasets/manifest.js';
import { RecordSelectionCore } from '../../../app/src/datasets/record-selection.js';

const record = { id: 'a', modality: 'image', source: 'test', fields: {}, assets: [] };
const config = {
    version: 1,
    id: 'd',
    name: 'Test',
    targetCount: 1,
    quotas: [{ modality: 'image', source: 'test', count: 1 }],
};
const policy = parseCompletionPolicy({
    version: 1,
    profiles: [
        {
            id: 'review',
            criteria: [
                { id: 'manual', label: 'Review', kind: 'manual', field: 'reviewed' },
                {
                    id: 'quality',
                    label: 'Quality',
                    kind: 'field',
                    field: 'quality',
                    valueType: 'enum',
                    allowed: ['usable', 'rejected'],
                },
                {
                    id: 'measurement',
                    label: 'Measurement',
                    kind: 'field',
                    field: 'measurement',
                    valueType: 'number',
                    min: 0,
                    max: 10,
                },
                {
                    id: 'comment',
                    label: 'Comment',
                    kind: 'field',
                    field: 'comment',
                    valueType: 'text',
                    required: false,
                },
            ],
        },
    ],
});
test('completion uses validated typed evidence, not arbitrary truthiness', () => {
    assert.equal(evaluateCompletion(record, policy).status, 'pending');
    assert.equal(
        evaluateCompletion(
            { ...record, fields: { reviewed: 'true', quality: 'usable', measurement: 11 } },
            policy,
        ).complete,
        1,
    );
    assert.equal(
        evaluateCompletion(
            { ...record, fields: { reviewed: true, quality: 'rejected', measurement: 10 } },
            policy,
        ).status,
        'complete',
    );
    assert.equal(
        evaluateCompletion({ ...record, fields: { reviewed: true, quality: 'rejected' } }, policy)
            .status,
        'partial',
    );
    assert.equal(evaluateCompletion(record).status, 'unconfigured');
});
test('per-record and metadata profiles are conditional', () => {
    const p = parseCompletionPolicy({
        version: 1,
        profiles: [
            {
                id: 'special',
                appliesTo: { recordId: 'b' },
                criteria: [{ id: 'check', label: 'Check', kind: 'manual', field: 'ok' }],
            },
            {
                id: 'group',
                appliesTo: { field: 'group', equals: 'target' },
                criteria: [{ id: 'asset', label: 'Asset', kind: 'asset', assetIndex: 0 }],
            },
        ],
    });
    assert.equal(evaluateCompletion(record, p).status, 'unconfigured');
    assert.equal(
        evaluateCompletion({ ...record, id: 'b', fields: { ok: true } }, p).status,
        'complete',
    );
    assert.equal(
        evaluateCompletion({ ...record, fields: { group: 'target' } }, p).status,
        'pending',
    );
});
test('schema rejects invalid policies, duplicate criteria and reserved evidence fields', () => {
    for (const field of ['__proto__', 'constructor', VIEWER_FIELD, 'lyrelabs.scientific']) {
        assert.throws(
            () =>
                parseConfig({
                    ...config,
                    settings: {
                        completionPolicy: {
                            version: 1,
                            profiles: [
                                {
                                    id: 'p',
                                    criteria: [{ id: 'c', label: 'C', kind: 'manual', field }],
                                },
                            ],
                        },
                    },
                }),
            /criterion/,
        );
    }
    assert.throws(() => parseCompletionPolicy({ version: 2, profiles: [] }));
    assert.throws(() =>
        parseCompletionPolicy({
            version: 1,
            profiles: [
                {
                    id: 'p',
                    criteria: [
                        { id: 'c', label: 'C', kind: 'annotation', type: 'interval', minCount: 0 },
                    ],
                },
            ],
        }),
    );
    assert.deepEqual(
        parseConfig({ ...config, settings: { completionPolicy: policy } }).settings
            .completionPolicy,
        policy,
    );
});
test('shared selection streams records, keeps only visible selection and rejects revisions', async () => {
    let revision = '1',
        reads = 0;
    const selection = new RecordSelectionCore('test', async () => ({
        revision: async () => revision,
        count: 500,
        async *scan() {
            for (let i = 0; i < 500; i++) {
                reads++;
                yield { id: `r${i}`, i };
            }
        },
    }));
    try {
        await selection.selectWhere((r) => r.i % 2 === 0);
        assert.equal(selection.count, 250);
        assert.equal(reads, 500);
        assert.deepEqual([...(await selection.visible(['r2', 'r3', 'r4']))], ['r2', 'r4']);
        let n = 0;
        for await (const row of selection.records()) {
            assert.equal(row.i % 2, 0);
            n++;
        }
        assert.equal(n, 250);
        revision = '2';
        await assert.rejects(async () => {
            for await (const _ of selection.records()) {
            }
        }, /changed/);
        await selection.clear();
        await selection.set(['r3'], true);
        assert.equal(selection.count, 1);
    } finally {
        await selection.clear();
    }
});
test('annotation criteria count only committed non-prediction evidence for exact asset positions', () => {
    const hash = 'a'.repeat(64);
    const assets = [
        { name: 'a.png', hash, size: 1, mime: 'image/png' },
        { name: 'b.png', hash, size: 1, mime: 'image/png' },
    ];
    const a = {
        id: '1',
        assetHash: hash,
        sourceInstanceId: 'record-asset-1',
        label: 'review',
        geometry: { type: 'interval', startMs: 1, endMs: 4 },
    };
    const p = parseCompletionPolicy({
        version: 1,
        profiles: [
            {
                id: 'annotation',
                criteria: [
                    {
                        id: 'interval',
                        label: 'Interval',
                        kind: 'annotation',
                        type: 'interval',
                        labelEquals: 'review',
                        minCount: 1,
                        assetIndex: 1,
                    },
                ],
            },
        ],
    });
    const evidence = (items) => ({
        ...record,
        assets,
        fields: { [VIEWER_FIELD]: { version: 1, items } },
    });
    assert.equal(
        evaluateCompletion(evidence([{ ...a, reviewStatus: 'prediction' }]), p).status,
        'pending',
    );
    assert.equal(
        evaluateCompletion(evidence([{ ...a, sourceInstanceId: 'record-asset-0' }]), p).status,
        'pending',
    );
    assert.equal(evaluateCompletion(evidence([a]), p).status, 'complete');
    assert.equal(evaluateCompletion(evidence([]), p).status, 'pending');
    assert.throws(() => evaluateCompletion(evidence([{ ...a, sourceInstanceId: undefined }]), p));
});

import {
    commitFlowReceipts,
    FLOW_RECEIPTS_FIELD,
    makeFlowReceipt,
} from '../../../app/src/datasets/flow-receipts.js';
import { selectedCollection } from '../../../app/src/datasets/selected-collection.js';
import {
    registerSelectedCollection,
    taskCollectionCatalogue,
} from '../../../app/src/execution/tasks/collection-catalogue.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeAcceptedFlow } from '../../../app/src/flows/execution.js';
import { controlRun, runCheckpoint } from '../../../app/src/flows/run-control.js';

test('selected collection freezes bounded rows, rejects mismatched references and expires', async () => {
    const signal = new AbortController().signal,
        a = { ...record, fields: { score: 1 } };
    const snap = await selectedCollection(
        (async function* () {
            yield a;
            yield { ...a, id: 'b' };
        })(),
        2,
        () => {},
        signal,
    );
    a.fields.score = 99;
    const unregister = registerSelectedCollection(snap.source);
    try {
        const open = await taskCollectionCatalogue.open(
            'dataset.records-ref',
            snap.source.reference,
            signal,
        );
        const rows = await open.range(0, 2, signal);
        assert.equal(rows[0].fields.score, 1);
        rows[0].fields.score = 42;
        assert.equal((await open.range(0, 1, signal))[0].fields.score, 1);
        await assert.rejects(open.range(1, 2, signal), /range/);
        await assert.rejects(
            taskCollectionCatalogue.open(
                'dataset.records-ref',
                { ...snap.source.reference, count: 3 },
                signal,
            ),
            /unavailable/,
        );
        const flow = {
            schemaVersion: 1,
            id: 'count',
            name: 'Count',
            group: 'explore',
            nodes: [
                {
                    id: 'selected',
                    type: 'input.selected-records',
                    version: 1,
                    x: 0,
                    y: 0,
                    settings: {},
                },
                {
                    id: 'count',
                    type: 'collection.record-count',
                    version: 1,
                    x: 250,
                    y: 0,
                    settings: {},
                },
            ],
            edges: [
                { id: 'connection', from: 'selected', out: 'records', to: 'count', in: 'records' },
            ],
        };
        const run = await executeAcceptedFlow(flow, createNodeRegistry(), signal, {
            inputs: {
                'selected-records': { type: 'dataset.records-ref', value: snap.source.reference },
            },
        });
        assert.equal(run.outputs.get('count').count.value, 2);
    } finally {
        unregister();
        await snap.dispose();
    }
    await assert.rejects(snap.source.check(), /closed/);
    await assert.rejects(
        selectedCollection(
            (async function* () {
                yield a;
            })(),
            2,
            () => {},
            signal,
        ),
        /membership/,
    );
});
test('processing receipts are committed, version/asset-specific and exclude input ports', () => {
    const r = {
        ...record,
        assets: [{ name: 'a.png', hash: 'a'.repeat(64), size: 1, mime: 'image/png' }],
    };
    const run = {
        flowId: 'review',
        flowHash: 'b'.repeat(64),
        completedAt: '2026-12-08T12:00:00Z',
        document: {
            nodes: [
                { id: 'source', type: 'input.asset' },
                { id: 'result', type: 'asset.summary' },
            ],
        },
        outputs: new Map([
            ['source', { asset: { type: 'asset', value: {} } }],
            ['result', { count: { type: 'number', value: 1 } }],
        ]),
    };
    const receipt = makeFlowReceipt(r, 0, 'project/review', 'run', run);
    assert.deepEqual(receipt.outputs, [{ node: 'result', port: 'count', type: 'number' }]);
    const p = parseCompletionPolicy({
        version: 1,
        profiles: [
            {
                id: 'p',
                criteria: [
                    {
                        id: 'r',
                        label: 'Run',
                        kind: 'flowResult',
                        flowId: 'review',
                        flowHash: run.flowHash,
                        assetIndex: 0,
                        output: { node: 'result', port: 'count', type: 'number' },
                    },
                ],
            },
        ],
    });
    const committed = commitFlowReceipts(r, [receipt]);
    assert.equal(evaluateCompletion(committed, p).status, 'complete');
    assert.equal(committed.fields[FLOW_RECEIPTS_FIELD].length, 1);
    assert.equal(commitFlowReceipts(committed, [receipt]).fields[FLOW_RECEIPTS_FIELD].length, 1);
    const changed = { ...committed, assets: [{ ...r.assets[0], name: 'renamed.png' }] };
    assert.equal(evaluateCompletion(changed, p).status, 'pending');
    assert.throws(() => commitFlowReceipts(changed, [receipt]), /changed/);
});
test('paused checkpoint resumes or cancels without leaking pending work', async () => {
    const a = new AbortController(),
        c = controlRun(a.signal);
    c.pause();
    let passed = false;
    const pending = runCheckpoint(a.signal).then(() => {
        passed = true;
    });
    await Promise.resolve();
    assert.equal(passed, false);
    c.resume();
    await pending;
    assert.equal(passed, true);
    c.pause();
    const aborted = runCheckpoint(a.signal);
    a.abort();
    await assert.rejects(aborted, { name: 'AbortError' });
});

test('temporal coverage requires gap-free reviewed intervals on the specified asset', () => {
    const hash = 'c'.repeat(64),
        assets = [{ name: 'a.wav', hash, size: 100, mime: 'audio/wav' }];
    const p = parseCompletionPolicy({
        version: 1,
        profiles: [
            {
                id: 'review',
                criteria: [
                    {
                        id: 'coverage',
                        label: 'Review interval',
                        kind: 'temporalCoverage',
                        assetIndex: 0,
                        startMs: 0,
                        endMs: 100,
                        labelEquals: 'review',
                    },
                ],
            },
        ],
    });
    const item = (id, startMs, endMs, reviewStatus) => ({
        id,
        assetHash: hash,
        label: 'review',
        geometry: { type: 'interval', startMs, endMs },
        ...(reviewStatus ? { reviewStatus } : {}),
    });
    const row = (items) => ({
        ...record,
        assets,
        fields: { [VIEWER_FIELD]: { version: 1, items } },
    });
    assert.equal(
        evaluateCompletion(row([item('a', 0, 50), item('b', 50, 100)]), p).status,
        'complete',
    );
    assert.equal(
        evaluateCompletion(row([item('a', 0, 50), item('b', 51, 100)]), p).status,
        'pending',
    );
    assert.equal(
        evaluateCompletion(row([item('a', 0, 50), item('b', 50, 100, 'prediction')]), p).status,
        'pending',
    );
});

import { exploreRangeIds } from '../../../app/src/datasets/explore-records.js';

test('cross-page range follows display order, both directions, and verifies endpoints and revisions', async () => {
    const revision = 'rev',
        pages = new Map([
            [0, ['c', 'd']],
            [4, ['a', 'e']],
            [9, ['b', 'f']],
        ]);
    const load = async (cursor) => ({
        revision,
        rows: pages.get(cursor.position).map((id) => ({ id, names: [] })),
        next:
            cursor.position === 9
                ? undefined
                : { position: cursor.position === 0 ? 4 : 9, revision },
    });
    const start = { cursor: { position: 0, revision }, offset: 1, id: 'd' },
        end = { cursor: { position: 9, revision }, offset: 0, id: 'b' };
    async function collect(rows) {
        const a = [];
        for await (const id of rows) a.push(id);
        return a;
    }
    assert.deepEqual(await collect(exploreRangeIds(start, end, load)), ['d', 'a', 'e', 'b']);
    assert.deepEqual(await collect(exploreRangeIds(end, start, load)), ['d', 'a', 'e', 'b']);
    assert.deepEqual(await collect(exploreRangeIds(start, start, load)), ['d']);
    await assert.rejects(
        collect(exploreRangeIds(start, { ...end, id: 'x' }, load)),
        /endpoints changed/,
    );
    await assert.rejects(
        collect(
            exploreRangeIds(start, { ...end, cursor: { ...end.cursor, revision: 'new' } }, load),
        ),
        /Dataset changed/,
    );
    const controller = new AbortController();
    const selection = new RecordSelectionCore('test', async () => ({
        revision: async () => revision,
        async *scan() {
            for (const id of ['c', 'd', 'a', 'e', 'b', 'f']) yield { id };
        },
    }));
    await selection.set(exploreRangeIds(start, end, load), true, controller.signal, revision);
    assert.equal(selection.count, 4);
    await assert.rejects(selection.set(['c'], true, controller.signal, 'wrong'), /Dataset changed/);
    controller.abort();
    await assert.rejects(selection.set(['c'], true, controller.signal), { name: 'AbortError' });
    assert.equal(selection.count, 4);
    await selection.clear();
});
test('conditional field, mask fraction and 3D distance criteria use committed evidence and preserve units', () => {
    const hash = 'd'.repeat(64),
        assets = [{ name: 'a.png', hash, size: 100, mime: 'image/png' }];
    const p = parseCompletionPolicy({
        version: 1,
        profiles: [
            {
                id: 'review',
                criteria: [
                    {
                        id: 'quality',
                        label: 'Quality',
                        kind: 'field',
                        field: 'quality',
                        valueType: 'enum',
                        allowed: ['usable', 'excluded'],
                    },
                    {
                        id: 'reason',
                        label: 'Reason',
                        kind: 'field',
                        field: 'reason',
                        valueType: 'text',
                        when: { field: 'quality', equals: 'excluded' },
                    },
                    {
                        id: 'mask',
                        label: 'Region',
                        kind: 'maskCoverage',
                        assetIndex: 0,
                        minFraction: 0.1,
                        maxFraction: 0.3,
                    },
                    {
                        id: 'distance',
                        label: 'Distance',
                        kind: 'spatialDistance',
                        assetIndex: 0,
                        frame: 'pdb-cartesian',
                        units: 'angstrom',
                        min: 1.9,
                        max: 2.2,
                    },
                ],
            },
        ],
    });
    const mask = {
        id: 'mask',
        assetHash: hash,
        label: 'region',
        geometry: { type: 'mask', width: 10, height: 10, runs: [0, 20] },
    };
    const distance = {
        id: 'dist',
        assetHash: hash,
        label: 'distance',
        geometry: {
            type: 'spatial-distance',
            frame: 'pdb-cartesian',
            units: 'angstrom',
            vertices: [
                [0, 0, 0],
                [2, 0, 0],
            ],
        },
    };
    const r = (quality, items, reason) => ({
        ...record,
        assets,
        fields: { quality, reason, [VIEWER_FIELD]: { version: 1, items } },
    });
    assert.equal(evaluateCompletion(r('usable', [mask, distance]), p).status, 'complete');
    assert.equal(evaluateCompletion(r('excluded', [mask, distance]), p).status, 'partial');
    assert.equal(
        evaluateCompletion(r('excluded', [mask, distance], 'Motion'), p).status,
        'complete',
    );
    assert.equal(
        evaluateCompletion(
            r('usable', [{ ...mask, geometry: { ...mask.geometry, runs: [] } }, distance]),
            p,
        ).complete,
        2,
    );
    assert.equal(
        evaluateCompletion(
            r('usable', [mask, { ...distance, geometry: { ...distance.geometry, units: 'mm' } }]),
            p,
        ).complete,
        2,
    );
    assert.equal(
        evaluateCompletion(r('usable', [{ ...mask, reviewStatus: 'prediction' }, distance]), p)
            .complete,
        2,
    );
    assert.throws(() =>
        parseCompletionPolicy({
            version: 1,
            profiles: [
                {
                    id: 'a',
                    criteria: [
                        {
                            id: 'x',
                            label: 'Mask',
                            kind: 'maskCoverage',
                            assetIndex: 0,
                            minFraction: 1.1,
                        },
                    ],
                },
            ],
        }),
    );
});

import {
    exploreMountEvent,
    parseExploreNavigation,
    readExploreMounts,
    readExploreNavigation,
    requestExploreMount,
    writeExploreMounts,
    writeExploreNavigation,
} from '../../../app/src/datasets/explore-navigation.js';
import { nativeSelectedRows } from '../../../app/src/datasets/selected-collection.js';

test('navigation persists only bounded scoped descriptors and prunes unmounted datasets', () => {
    const data = new Map();
    const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
    const scope = { userId: 'u', projectId: 'p' },
        first = { position: 0, revision: 'r' },
        page = { position: 64, revision: 'r' };
    const view = {
        query: 'abc',
        modality: 'image',
        source: '',
        sort: 'stored',
        reverse: false,
        cursor: page,
        previous: [first],
        expanded: 'r7',
        records: [{ secret: 'payload' }],
    };
    writeExploreNavigation(
        scope,
        ['a', 'b'],
        {
            root: 'a',
            views: new Map([
                ['a', view],
                ['b', view],
                ['unmounted', view],
            ]),
        },
        storage,
    );
    const restored = readExploreNavigation(scope, ['a'], storage);
    assert.equal(restored.root, 'a');
    assert.equal(restored.views.size, 1);
    assert.deepEqual(restored.views.get('a').cursor, page);
    assert.deepEqual(restored.views.get('a').previous, [first]);
    assert.equal(restored.views.get('a').records, undefined);
    assert.ok(![...data.values()][0].includes('payload'));
    assert.equal(readExploreNavigation({ ...scope, userId: 'v' }, ['a'], storage).views.size, 0);
    assert.equal(readExploreNavigation({ ...scope, projectId: 'q' }, ['a'], storage).views.size, 0);
});
test('navigation rejects malformed, stale-history and unversioned cursors while preserving filters', () => {
    for (const cursor of [
        { position: 64, revision: 'unversioned-preview' },
        { position: -1, revision: 'r' },
        { position: 64, revision: 'different' },
        { position: 64, revision: 'r', index: 123 },
    ]) {
        const state = parseExploreNavigation(
            {
                version: 1,
                root: 'a',
                views: [
                    [
                        'a',
                        {
                            query: 'filter',
                            sort: 'id',
                            cursor,
                            previous: [{ position: 0, revision: 'r' }],
                        },
                    ],
                ],
            },
            ['a'],
        );
        assert.equal(state.views.get('a').cursor, undefined);
        assert.deepEqual(state.views.get('a').previous, []);
        assert.equal(state.views.get('a').query, 'filter');
    }
    assert.equal(parseExploreNavigation({ version: 2 }, ['a']).views.size, 0);
});
test('native selected collection preserves original preview metadata and paths without fabricated asset identity', async () => {
    const signal = new AbortController().signal;
    const preview = {
        record: { id: 'native-1', modality: 'numeric', source: 'native', fields: { value: 12.5 } },
        assets: [{ path: 'observations/raw.csv', mime: 'text/csv' }],
    };
    const rows = async function* () {
        yield { id: 'native-1', preview };
    };
    const snapshot = await selectedCollection(nativeSelectedRows(rows()), 1, () => {}, signal);
    const unregister = registerSelectedCollection(snapshot.source);
    try {
        const open = await taskCollectionCatalogue.open(
            'dataset.records-ref',
            snapshot.source.reference,
            signal,
        );
        assert.deepEqual(await open.range(0, 1, signal), [preview]);
        const flow = {
            schemaVersion: 1,
            id: 'count-native',
            name: 'Count',
            group: 'explore',
            nodes: [
                {
                    id: 'selected',
                    type: 'input.selected-records',
                    version: 1,
                    x: 0,
                    y: 0,
                    settings: {},
                },
                {
                    id: 'count',
                    type: 'collection.record-count',
                    version: 1,
                    x: 250,
                    y: 0,
                    settings: {},
                },
            ],
            edges: [
                { id: 'connection', from: 'selected', out: 'records', to: 'count', in: 'records' },
            ],
        };
        const run = await executeAcceptedFlow(flow, createNodeRegistry(), signal, {
            inputs: {
                'selected-records': {
                    type: 'dataset.records-ref',
                    value: snapshot.source.reference,
                },
            },
        });
        assert.equal(run.outputs.get('count').count.value, 1);
    } finally {
        unregister();
        await snapshot.dispose();
    }
    await assert.rejects(
        selectedCollection(
            nativeSelectedRows(
                (async function* () {
                    yield { id: 'wrong', preview };
                })(),
            ),
            1,
            () => {},
            signal,
        ),
        /mismatch/,
    );
});

test('explicit native numerical collection values preserve scientific values and fingerprint without materializing media', async () => {
    const { nativeRecordDigest } = await import('../../../app/src/datasets/native-source.js');
    const numeric = {
        id: 'n',
        modality: 'numeric',
        source: 'native',
        fields: { shape: [4] },
        assets: [],
    };
    const full = { ...numeric, fields: { ...numeric.fields, values: [1, 2, 'NaN', 4] } };
    const media = { record: { ...numeric, id: 'm' }, assets: [], viewerAssets: ['m.wav'] };
    const signal = new AbortController().signal;
    async function* rows() {
        yield { id: 'n', preview: { record: numeric, assets: [] } };
        yield { id: 'm', preview: media };
    }
    const opened = [];
    const snapshot = await selectedCollection(
        nativeSelectedRows(rows(), undefined, async (id) => {
            opened.push(id);
            return full;
        }),
        2,
        () => {},
        signal,
    );
    try {
        const selected = await snapshot.source.range(0, 2, signal);
        assert.deepEqual(opened, ['n']);
        assert.deepEqual(selected[0].record.fields.values, [1, 2, 'NaN', 4]);
        assert.equal(selected[0].record.nativeSourceDigest, await nativeRecordDigest(full));
        assert.deepEqual(selected[0].assets, []);
        assert.deepEqual(selected[1], media);
        const unregister = registerSelectedCollection(snapshot.source);
        try {
            const flow = {
                schemaVersion: 1,
                id: 'count-values',
                name: 'Native values',
                nodes: [
                    {
                        id: 'selected',
                        type: 'input.selected-records',
                        version: 1,
                        x: 0,
                        y: 0,
                        settings: {},
                    },
                    {
                        id: 'count',
                        type: 'collection.record-count',
                        version: 1,
                        x: 250,
                        y: 0,
                        settings: {},
                    },
                ],
                edges: [
                    {
                        id: 'connection',
                        from: 'selected',
                        out: 'records',
                        to: 'count',
                        in: 'records',
                    },
                ],
            };
            const run = await executeAcceptedFlow(flow, createNodeRegistry(), signal, {
                inputs: {
                    'selected-records': {
                        type: 'dataset.records-ref',
                        value: snapshot.source.reference,
                    },
                },
            });
            assert.equal(run.outputs.get('count').count.value, 2);
        } finally {
            unregister();
        }
    } finally {
        await snapshot.dispose();
    }
    for (const bad of [
        { ...full, id: 'wrong' },
        { ...full, fields: { ...full.fields, shape: [3] } },
        { ...full, assets: [{ hash: 'a'.repeat(64), name: 'x', mime: 'text/plain', size: 1 }] },
    ])
        await assert.rejects(
            selectedCollection(
                nativeSelectedRows(rows(), undefined, async () => bad),
                2,
                () => {},
                signal,
            ),
            /identity|metadata/,
        );
    await assert.rejects(
        selectedCollection(
            nativeSelectedRows(
                rows(),
                async () => ({ digest: 'b'.repeat(64), fields: { reviewed: true } }),
                async () => full,
            ),
            2,
            () => {},
            signal,
        ),
        /snapshot changed/,
    );
    await assert.rejects(
        selectedCollection(
            nativeSelectedRows(rows(), undefined, async () => ({
                ...full,
                fields: { ...full.fields, values: ['x'.repeat(1024 * 1024)] },
            })),
            2,
            () => {},
            signal,
        ),
        /budget|oversized/,
    );
});

test('dataset review handoff mounts and expands the requested root without changing other scoped views', () => {
    const entries = new Map();
    const storage = {
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
    };
    const scope = { userId: 'reviewer', projectId: 'study' };
    const reverseOrder = { projectId: scope.projectId, userId: scope.userId };
    const events = new EventTarget();
    const received = [];
    events.addEventListener(exploreMountEvent, (event) => {
        received.push(event.detail);
    });
    writeExploreMounts(scope, ['existing'], storage);
    writeExploreNavigation(
        scope,
        ['existing'],
        {
            root: 'existing',
            views: new Map([
                [
                    'existing',
                    {
                        query: 'gene',
                        modality: '',
                        source: '',
                        sort: 'id',
                        reverse: true,
                        previous: [],
                    },
                ],
            ]),
        },
        storage,
    );
    const request = requestExploreMount(reverseOrder, 'review', storage, events);
    assert.deepEqual(request.mounts, ['existing', 'review']);
    assert.deepEqual(received, [request]);
    assert.deepEqual(readExploreMounts(scope, storage), ['existing', 'review']);
    const nav = readExploreNavigation(scope, request.mounts, storage);
    assert.equal(nav.root, 'review');
    assert.equal(nav.views.get('existing').query, 'gene');
    assert.equal(nav.views.get('existing').reverse, true);
    assert.deepEqual(requestExploreMount(scope, 'review', storage, events).mounts, request.mounts);
    assert.deepEqual(readExploreMounts({ ...scope, userId: 'other' }, storage), []);
    assert.deepEqual(readExploreMounts({ ...scope, projectId: 'other' }, storage), []);
    const full = Array.from({ length: 64 }, (_, index) => `dataset-${index}`);
    writeExploreMounts(scope, full, storage);
    assert.throws(
        () => requestExploreMount(scope, 'overflow', storage, events),
        /Unmount a dataset/,
    );
    assert.deepEqual(readExploreMounts(scope, storage), full);
});

test('record handoff is one-shot and scoped to the matching project and account', async () => {
    const { takeExploreRecordRequest } = await import(
        '../../../app/src/datasets/explore-navigation.js'
    );
    const scope = { userId: 'record-user', projectId: 'record-project' };
    const map = new Map();
    const storage = {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => map.set(key, value),
    };
    const events = new EventTarget();
    const request = requestExploreMount(scope, 'device', storage, events, {
        id: 'recording.mcap',
        index: 0,
    });
    assert.equal(takeExploreRecordRequest({ ...scope, projectId: 'other' }), undefined);
    assert.deepEqual(takeExploreRecordRequest(scope), request);
    assert.equal(takeExploreRecordRequest(scope), undefined);
    assert.deepEqual(readExploreMounts(scope, storage), ['device']);
});
