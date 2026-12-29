// tests/integration/workspace/owned-project-edits.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

import * as argsApi from '../../../app/src/capabilities/arguments.js';
import { presentResource } from '../../../app/src/capabilities/navigation.js';
import * as results from '../../../app/src/capabilities/results.js';
import { editRecordAnnotations } from '../../../app/src/datasets/annotation-edits.js';
import { BatchRequests } from '../../../app/src/datasets/batch-request.js';
import * as resources from '../../../app/src/projects/project-files.js';

const scope = { userId: 'account', projectId: '01234567-89ab-4cde-8fab-0123456789ab' };
const config = {
    version: 1,
    id: 'digits',
    name: 'Digits',
    targetCount: 2,
    quotas: [{ modality: 'image', source: 'test', count: 2 }],
    settings: { annotationField: { key: 'regions', format: 'items' } },
};
const asset = { hash: 'a'.repeat(64), name: 'digit.png', mime: 'image/png', size: 10 };
const item = {
    id: 'one',
    assetHash: asset.hash,
    label: 'Digit',
    geometry: {
        type: 'box',
        points: [
            [0.1, 0.2],
            [0.7, 0.8],
        ],
    },
    reviewStatus: 'reviewed',
};
const record = {
    id: 'record',
    modality: 'image',
    source: 'test',
    assets: [asset],
    fields: { regions: [item] },
};
test('annotation edits retain identity and reject provenance changes', () => {
    const added = { ...item, id: 'two' };
    delete added.reviewStatus;
    const doc = editRecordAnnotations(config, record, [
        { type: 'update', id: 'one', changes: { label: 'Nine' } },
        { type: 'add', item: added },
    ]);
    assert.equal(doc.items[0].label, 'Nine');
    assert.equal(doc.items[0].assetHash, asset.hash);
    assert.equal(doc.items[1].reviewStatus, 'reviewed');
    assert.equal(record.fields.regions[0].label, 'Digit');
    assert.deepEqual(
        editRecordAnnotations(config, record, [{ type: 'remove', id: 'one' }]).items,
        [],
    );
    assert.throws(() =>
        editRecordAnnotations(config, record, [
            { type: 'update', id: 'one', changes: { assetHash: 'b'.repeat(64) } },
        ]),
    );
    assert.throws(() =>
        editRecordAnnotations(config, record, [
            { type: 'add', item: { ...added, provenance: {} } },
        ]),
    );
    assert.throws(
        () =>
            editRecordAnnotations(config, { ...record, assets: [asset, asset], fields: {} }, [
                { type: 'add', item: added },
            ]),
        /ambiguous/,
    );
});
test('shared batch request owns workspace until cleanup completes', async () => {
    const batches = new BatchRequests();
    let finish;
    let closes = 0;
    const request = {
        scope,
        selections: [],
        close: () => {
            closes++;
            return new Promise((resolve) => {
                finish = resolve;
            });
        },
    };
    assert.throws(() => batches.open(request, { ...scope, userId: 'other' }), /Workspace changed/);
    batches.open(request, scope);
    assert.throws(() => batches.open({ ...request }, scope), /current batch/);
    const closing = batches.close(request);
    await batches.close(request);
    assert.equal(closes, 1);
    assert.equal(batches.snapshot.request, request);
    finish();
    await closing;
    const next = { ...request, close: () => {} };
    batches.open(next, scope);
    await batches.close(request);
    assert.equal(batches.snapshot.request, next);
    await batches.close(next);
    assert.equal(batches.snapshot.request, null);
});
function loadOwner(owner, modules) {
    const source = readFileSync(
        new URL(`../../../packages/plugins/${owner}/src/capabilities.ts`, import.meta.url),
        'utf8',
    );
    const code = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports = {};
    new Function('exports', 'require', code)(exports, (name) => {
        const key = name.split('/').at(-1);
        if (key === 'navigation.js')
            return { openDatasetPage: () => assert.fail('Unexpected navigation') };
        if (!Object.hasOwn(modules, key)) throw Error(`Unmapped owner import: ${name}`);
        return key === 'capabilities.js' ? { ...modules[key], presentResource } : modules[key];
    });
    return exports;
}
test('IDE owner commits batch once and rejects protected descendants and binary writes', async () => {
    const { filesCapabilities: owner } = loadOwner('ide', {
        'resources.js': { ...resources, PROJECT_FILE_CHANGED: 'test-file-change' },
        'capabilities.js': { ...argsApi, ...results },
    });
    const snapshot = await resources.snapshotProjectFiles({
        files: new Map([
            ['notes/a.txt', new Blob(['a'], { type: 'text/plain' })],
            ['notes/image.png', new Blob(['image'], { type: 'image/png' })],
            ['private/credentials.json', new Blob(['s'], { type: 'application/json' })],
        ]),
        directories: [],
    });
    let committed;
    let count = 0;
    let stale = false;
    const store = {
        read: async () => snapshot,
        commitDraft: async (project, tree, revision, draft) => {
            assert.equal(project, 'files');
            assert.equal(revision, snapshot.revision);
            assert.equal(draft, null);
            if (stale) throw Error('Head changed');
            count++;
            committed = tree;
            return tree.revision;
        },
    };
    const previous = globalThis.window;
    globalThis.window = new EventTarget();
    try {
        const args = { project: 'files', revision: snapshot.revision };
        const presentations = [];
        const context = {
            scope,
            store,
            guard() {},
            present: (request) => {
                presentations.push(request);
            },
        };
        await owner.edit_files(
            {
                ...args,
                edits: [
                    { type: 'mkdir', path: 'out' },
                    { type: 'move', path: 'notes/a.txt', to: 'out/a.txt' },
                    { type: 'write', path: 'out/a.txt', content: 'updated' },
                ],
            },
            context,
        );
        assert.equal(count, 1);
        assert.equal(
            await resources.projectTree(committed).files.get('out/a.txt').text(),
            'updated',
        );
        assert.deepEqual(
            presentations.map((p) => p.view.resource),
            [{ project: 'files', revision: committed.revision, path: 'out/a.txt' }],
        );
        assert.equal(resources.projectTree(snapshot).files.has('out/a.txt'), false);
        for (const type of ['move', 'remove'])
            await assert.rejects(
                owner.edit_files(
                    {
                        ...args,
                        edits: [
                            { type, path: 'private', ...(type === 'move' ? { to: 'out' } : {}) },
                        ],
                    },
                    context,
                ),
                /Protected/,
            );
        await assert.rejects(
            owner.edit_files(
                {
                    ...args,
                    edits: [
                        { type: 'move', path: 'notes/image.png', to: 'image.txt' },
                        { type: 'write', path: 'image.txt', content: 'text' },
                    ],
                },
                context,
            ),
            /text file/,
        );
        assert.equal(count, 1);
        stale = true;
        await assert.rejects(
            owner.write_file({ ...args, path: 'notes/a.txt', content: 'stale' }, context),
            /Head changed/,
        );
        assert.equal(count, 1);
    } finally {
        globalThis.window = previous;
    }
});

test('dataset owner hands reviewed selection to the shared batch host', async () => {
    const batches = new BatchRequests();
    let cleared = 0;
    let selected;
    const { annotationRecordRevision } = await import(
        '../../../app/src/datasets/annotation-demonstration.js'
    );
    class Selection {
        constructor(dataset) {
            assert.equal(dataset, 'digits');
        }
        async set(ids, value, _signal, revision) {
            assert.equal(value, true);
            assert.equal(revision, '"collection-revision"');
            selected = ids;
        }
        async clear() {
            cleared++;
        }
    }
    const { datasetCapabilities: owner } = loadOwner('datasets', {
        'resources.js': {
            readAuthoredFlowEntry: () => ({ key: 'flow-key', flow: {} }),
            flowRevisionHash: async () => 'flow-revision',
            sampleScope: () => scope,
        },
        'datasets.js': {
            annotationRecordRevision,
            isNativeProjectDataset: () => false,
            projectCollection: async () => ({
                layout: { revision: async () => 'collection-revision' },
            }),
            readProjectRecord: async () => ({ config, record }),
            RecordSelection: Selection,
            batchRequests: batches,
        },
        'capabilities.js': { ...argsApi, ...results },
    });
    const context = { scope, signal: new AbortController().signal, guard() {} };
    const args = {
        dataset: 'digits',
        flow: 'flow',
        revision: 'flow-revision',
        targets: [{ record: 'record', revision: await annotationRecordRevision(record) }],
    };
    assert.equal(
        JSON.parse(await owner.prepare_batch(args, context)).status,
        'awaiting batch review',
    );
    assert.deepEqual(selected, ['record']);
    assert.deepEqual(batches.snapshot.request.initialFlow, {
        key: 'flow-key',
        revision: 'flow-revision',
    });
    await assert.rejects(owner.prepare_batch(args, context), /current batch/);
    assert.equal(cleared, 1);
    await batches.close(batches.snapshot.request);
    assert.equal(cleared, 2);
    await owner.prepare_batch({ ...args, mode: 'collection' }, context);
    assert.equal(batches.snapshot.request.initialFlow.mode, 'collection');
    await batches.close(batches.snapshot.request);
    assert.equal(cleared, 3);
    await assert.rejects(
        owner.prepare_batch({ ...args, targets: [{ record: 'record', revision: 'old' }] }, context),
        /Record changed/,
    );
    assert.equal(cleared, 4);
    assert.equal(batches.snapshot.request, null);
});

test('demonstration preview pins source and target revisions before atomic publication', async () => {
    const demonstration = await import('../../../app/src/datasets/annotation-demonstration.js');
    const transformation = await import('../../../app/src/datasets/annotation-transformation.js');
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const before = record,
        after = {
            ...record,
            id: 'after',
            fields: {
                regions: [
                    {
                        ...item,
                        geometry: {
                            type: 'box',
                            points: [
                                [0.2, 0.2],
                                [0.8, 0.8],
                            ],
                        },
                    },
                ],
            },
        },
        target = { ...record, id: 'target' };
    const rows = new Map([before, after, target].map((row) => [row.id, row]));
    let commits = 0;
    const { datasetCapabilities: owner } = loadOwner('datasets', {
        'resources.js': { hashBlob },
        'datasets.js': {
            ...demonstration,
            ...transformation,
            isNativeProjectDataset: () => false,
            readProjectRecord: async (_dataset, id) => ({ config, record: rows.get(id) }),
            mutateProjectRecords: async (_dataset, mutations) => {
                const changed = [];
                for (const mutation of mutations)
                    changed.push([
                        mutation.id,
                        await mutation.update(rows.get(mutation.id), config),
                    ]);
                for (const [id, row] of changed) rows.set(id, row);
                commits++;
            },
        },
        'capabilities.js': { ...argsApi, ...results },
    });
    const ref = async (row) => ({
        record: row.id,
        revision: await demonstration.annotationRecordRevision(row),
    });
    const args = {
        dataset: 'digits',
        before: { ...(await ref(before)), annotation: 'one' },
        after: { ...(await ref(after)), annotation: 'one' },
        targets: [{ ...(await ref(target)), annotations: ['one'] }],
    };
    const context = { scope, guard() {}, signal: new AbortController().signal };
    const preview = JSON.parse(await owner.preview_annotation_transformation(args, context));
    assert.equal(commits, 0);
    assert.equal(preview.records, 1);
    await assert.rejects(
        owner.apply_annotation_transformation({ ...args, plan: 'wrong' }, context),
        /Preview/,
    );
    assert.equal(commits, 0);
    rows.set('target', { ...target, fields: { ...target.fields, label: 'new' } });
    await assert.rejects(
        owner.apply_annotation_transformation({ ...args, plan: preview.plan }, context),
        /changed/,
    );
    assert.equal(commits, 0);
    rows.set('target', target);
    await owner.apply_annotation_transformation({ ...args, plan: preview.plan }, context);
    assert.equal(commits, 1);
    assert.deepEqual(
        rows.get('target').fields.regions[0].geometry.points,
        after.fields.regions[0].geometry.points,
    );
    assert.deepEqual(rows.get('record'), before);
});

test('session group edits share the existing account-scoped store and reject stale changes', async () => {
    const {
        createSessionGroup,
        assignSessionGroup,
        removeSessionGroup,
        readSessionGroups,
        saveSessionGroups,
        sessionGroupRevision,
    } = await import('../../../app/src/session/groups.js');
    const storage = new Map(),
        previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
        },
    });
    try {
        const initial = readSessionGroups(scope),
            next = createSessionGroup(initial, 'Review', 'review');
        const assigned = assignSessionGroup(next, 'session:record', 'review');
        saveSessionGroups(scope, assigned, initial);
        assert.deepEqual(readSessionGroups(scope), assigned);
        assert.deepEqual(readSessionGroups({ ...scope, userId: 'other' }), initial);
        assert.notEqual(await sessionGroupRevision(initial), await sessionGroupRevision(assigned));
        assert.throws(() => saveSessionGroups(scope, next, initial), /changed/);
        assert.throws(() => createSessionGroup(next, 'Review', 'new'), /already exists/);
        const removed = removeSessionGroup(assigned, 'review');
        saveSessionGroups(scope, removed, assigned);
        assert.deepEqual(readSessionGroups(scope), initial);
    } finally {
        if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
        else delete globalThis.localStorage;
    }
});

test('owner add and edit actions return persisted geometry and revision', async () => {
    const { annotationRecordRevision } = await import(
        '../../../app/src/datasets/annotation-demonstration.js'
    );
    const { readRecordAnnotations, writeRecordAnnotations } = await import(
        '../../../app/src/datasets/record-annotations.js'
    );
    let saved = { ...record, fields: {} };
    const { datasetCapabilities: owner } = loadOwner('datasets', {
        'resources.js': { draftFromRecord: () => ({}) },
        'datasets.js': {
            annotationRecordRevision,
            editRecordAnnotations,
            readRecordAnnotations,
            readProjectRecord: async () => ({ config, record: saved }),
            commitDatasetAnnotation: async ({ viewer }) => {
                saved = {
                    ...saved,
                    fields: writeRecordAnnotations(saved, saved.fields, viewer, config),
                };
                return saved;
            },
        },
        'capabilities.js': { ...argsApi, ...results },
    });
    const context = { scope, guard() {}, signal: new AbortController().signal };
    const args = {
        dataset: config.id,
        record: record.id,
        revision: await annotationRecordRevision(saved),
    };
    const added = { ...item };
    delete added.reviewStatus;
    const first = JSON.parse(await owner.annotate_record({ ...args, items: [added] }, context));
    assert.deepEqual(first.items[0].geometry, added.geometry);
    const geometry = {
        type: 'box',
        points: [
            [0.2, 0.3],
            [0.6, 0.7],
        ],
    };
    const changed = JSON.parse(
        await owner.edit_annotations(
            {
                ...args,
                revision: first.revision,
                edits: [{ type: 'update', id: added.id, changes: { geometry } }],
            },
            context,
        ),
    );
    assert.notEqual(changed.revision, first.revision);
    assert.deepEqual(changed.items[0].geometry, geometry);
    const read = JSON.parse(await owner.read_annotations(args, context));
    assert.deepEqual(read.items[0].geometry, geometry);
    assert.equal(read.revision, changed.revision);
});
