// tests/integration/execution/task-workspace.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    imageCuboid,
    imageCuboidCorners,
    rotateImageCuboid,
} from '../../../app/src/annotations/box3d.js';
import {
    annotationColor,
    categorySelection,
    validateCategoryRules,
} from '../../../app/src/annotations/categories.js';
import { validateAnnotations, validateGeometry } from '../../../app/src/annotations/document.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import {
    recordEvidenceAnnotations,
    recordSourceGroups,
} from '../../../app/src/datasets/record-sources.js';
import { modelStarters } from '../../../app/src/models/starters.js';
import { addTaskPreset } from '../../../app/src/projects/tools.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import {
    explorerPreferenceKey,
    moveViewportPane,
    orderedViewportPanes,
    readExplorerPreferences,
    updateExplorerPreferences,
} from '../../../app/src/viewers/preferences.js';
import { SampleTabStore, sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import { validateViewerProfile } from '../../../app/src/viewers/tools.js';

const hash = 'a'.repeat(64),
    geometry = {
        type: 'box',
        points: [
            [0.3, 0.3],
            [0.6, 0.6],
        ],
    };
const categories = [
    { id: 'car', name: 'Car', color: '#224466' },
    { id: 'vehicle', name: 'Vehicle', color: '#224466' },
    { id: 'pedestrian', name: 'Pedestrian', color: '#bb6622' },
];
const box = { id: 'test', assetHash: hash, geometry, label: 'manual' };
test('image cuboid rotations preserve dimensions and unit frame for each axis', () => {
    const original = imageCuboid([0.32, 0.36], [0.6, 0.63]);
    for (const axis of [0, 1, 2]) {
        const next = rotateImageCuboid(original, axis, 0.35);
        validateGeometry(next);
        assert.notDeepEqual(imageCuboidCorners(next), imageCuboidCorners(original));
        assert.deepEqual(next.size, original.size);
        assert.equal(next.frame, original.frame);
        assert.equal(next.rotation[axis], 0.35);
    }
    assert.deepEqual(original.rotation, [0, 0, 0]);
    assert.throws(() => rotateImageCuboid(original, 0, NaN));
});
test('category vocabularies allow shared colors and single/multiple selection; round-trip old and new documents', async () => {
    const rule = { geometry: 'box', multiple: true, extensible: false, categories };
    assert.deepEqual(validateCategoryRules([rule]), [rule]);
    assert.deepEqual(categorySelection(rule, [categories[0]], 'vehicle'), categories.slice(0, 2));
    assert.deepEqual(categorySelection({ ...rule, multiple: false }, [categories[0]], 'vehicle'), [
        categories[1],
    ]);
    assert.throws(() => categorySelection(rule, [], 'unknown'));
    assert.equal(annotationColor(categories), '#224466');
    assert.throws(() =>
        validateCategoryRules([{ ...rule, categories: [categories[0], categories[0]] }]),
    );
    assert.deepEqual(
        validateViewerProfile({ version: 1, tools: ['box'], categoryRules: [rule] }).categoryRules,
        [rule],
    );
    assert.deepEqual(validateAnnotations({ version: 1, items: [box] }).items, [box]);
    const sample = { name: 'test.png', mime: 'image/png', blob: new Blob(['synthetic']) };
    const item = {
        ...box,
        assetHash: await hashBlob(sample.blob),
        categories: categories.slice(0, 2),
    };
    const session = await createViewerSession(sample, [item]);
    const restored = await viewerSessionSample(await unpackSession(await packSession(session)));
    assert.deepEqual(restored.viewerDraft.items[0].categories, item.categories);
});
test('project UI preferences are independent, bounded and merged across controls', () => {
    const data = new Map(),
        store = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
    const a = explorerPreferenceKey({ userId: 'alice', projectId: 'a' }),
        b = explorerPreferenceKey({ userId: 'alice', projectId: 'b' });
    updateExplorerPreferences(store, a, { timelineHeight: 390 });
    updateExplorerPreferences(store, a, { inspectorWidth: 900, timelineCollapsed: true });
    assert.equal(readExplorerPreferences(store, a).timelineHeight, 390);
    assert.equal(readExplorerPreferences(store, a).inspectorWidth, 560);
    assert.equal(readExplorerPreferences(store, b).timelineCollapsed, false);
});
test('sample tabs preserve independent drafts and identify duplicate record assets by declared index', () => {
    const sample = { name: 'same.png', mime: 'image/png', blob: new Blob(['a']) },
        store = new SampleTabStore();
    const a = { ...sample, reference: { datasetId: 'd', recordId: 'r', hash, assetIndex: 0 } },
        b = { ...a, reference: { ...a.reference, assetIndex: 1 } };
    const ka = sampleTabKey(a),
        kb = sampleTabKey(b);
    assert.notEqual(ka, kb);
    assert.equal(sampleTabKey({ ...a }), ka);
    store.open(ka, a, []);
    store.open(kb, b, []);
    store.patch(ka, { items: [box] });
    assert.equal(store.dirty(ka), true);
    assert.deepEqual(store.get(kb).items, []);
    store.open(ka, { ...a }, []);
    assert.deepEqual(store.get(ka).items, [box]);
    assert.equal(store.close(ka).key, kb);
});
test('declared record variants can have any names and count, with asset-scoped evidence copies', () => {
    const assets = [
        { hash, name: 'one.png', mime: 'image/png', size: 1 },
        { hash: 'b'.repeat(64), name: 'two.webm', mime: 'video/webm', size: 1 },
        { hash: 'c'.repeat(64), name: 'text.txt', mime: 'text/plain', size: 1 },
    ];
    const config = {
        version: 1,
        id: 'd',
        name: 'Pilot',
        targetCount: 1,
        quotas: [],
        settings: { fields: [{ key: 'conditions', label: 'Conditions', type: 'variants' }] },
    };
    const record = {
        id: 'r',
        modality: 'mixed',
        source: 'test',
        assets,
        fields: {
            conditions: [
                {
                    id: 'control',
                    assetIndices: [0],
                    answer: 'a',
                    evidenceSets: [[{ assetIndex: 0, bbox: [0.1, 0.2, 0.3, 0.4] }]],
                },
                {
                    id: 'variant-z',
                    assetIndices: [1],
                    answer: 'b',
                    evidenceSets: [
                        [{ assetIndex: 1, interval: [1, 2], bbox: [0.2, 0.2, 0.4, 0.4] }],
                    ],
                },
                {
                    id: 'other',
                    assetIndices: [2],
                    answer: 'c',
                    evidenceSets: [[{ assetIndex: 2, characterSpan: [2, 4] }]],
                },
            ],
        },
    };
    assert.deepEqual(
        recordSourceGroups(config, record).map((g) => g.name),
        ['All assets', 'control', 'variant-z', 'other'],
    );
    const original = structuredClone(record);
    const [item] = recordEvidenceAnnotations(config, record, 1);
    assert.equal(item.assetHash, assets[1].hash);
    assert.equal(item.geometry.type, 'box');
    assert.equal(item.timeMs, 1000);
    assert.equal(item.endTimeMs, 2000);
    assert.equal(recordEvidenceAnnotations(config, record, 2)[0].geometry.type, 'span');
    assert.deepEqual(record, original);
});
test('task presets compose discovery filters without changing saved project or excluding compatible model starters', () => {
    const groups = addTaskPreset(['audio'], 'series');
    assert.ok(groups.includes('audio') && groups.includes('signals'));
    const tensor = modelStarters.find((m) => m.id === 'tensor');
    assert.equal(tensor.formats.includes('text'), true);
    assert.equal(tensor.formats.includes('image'), false);
    assert.ok(modelStarters.find((m) => m.id === 'image').formats.includes('image'));
});

test('viewport layout preferences preserve pane identity, independent heights and an unlocked default', () => {
    const data = new Map(),
        store = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
    const key = explorerPreferenceKey({ userId: 'alice', projectId: 'layout' });
    assert.equal(readExplorerPreferences(store, key).viewportLayoutLocked, false);
    assert.equal(readExplorerPreferences(store, key).independentPaneHeights, false);
    const grid = {
        order: ['view:second', 'primary', 'view:second'],
        heights: [
            { id: 'primary', height: 2600 },
            { id: 'view:second', height: 80 },
            { id: 'primary', height: 20 },
        ],
        rows: [2400, 200, 100],
    };
    const saved = updateExplorerPreferences(store, key, {
        viewportGrid: grid,
        independentPaneHeights: true,
        viewportLayoutLocked: true,
    });
    assert.deepEqual(saved.viewportGrid, {
        order: ['view:second', 'primary'],
        heights: [
            { id: 'primary', height: 2600 },
            { id: 'view:second', height: 120 },
        ],
        rows: [2400, 200, 120],
    });
    assert.deepEqual(readExplorerPreferences(store, key), saved);
    assert.deepEqual(saved.liveViewportGrid, { order: [], heights: [], rows: [] });
    assert.deepEqual(
        orderedViewportPanes(['primary', 'view:new', 'view:second'], saved.viewportGrid.order),
        ['view:second', 'primary', 'view:new'],
    );
    assert.deepEqual(
        moveViewportPane(['view:second', 'primary', 'view:new'], 'primary', 'view:new'),
        ['view:second', 'view:new', 'primary'],
    );
    assert.deepEqual(moveViewportPane(['primary', 'view:new'], 'missing', 'primary'), [
        'primary',
        'view:new',
    ]);
    const unlocked = updateExplorerPreferences(store, key, { viewportLayoutLocked: false });
    assert.deepEqual(unlocked.viewportGrid, saved.viewportGrid);
});
