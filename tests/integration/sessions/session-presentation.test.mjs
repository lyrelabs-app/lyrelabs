// tests/integration/sessions/session-presentation.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createSourceCollection,
    sourceCollection,
} from '../../../app/src/session/source-collection.js';
import {
    attachViewerData,
    createViewerSession,
    validateViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { SampleTabStore, sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import {
    editPresentation,
    emptyPresentation,
    layerPreferenceKey,
    MAX_SCIENTIFIC_BYTES,
    MAX_SCIENTIFIC_LAYERS,
    presentationLayerVisible,
    retainArtifactSnapshots,
    trackOwnerKey,
    trackPreferenceKey,
    validateSessionPresentation,
    viewportSourceBinding,
} from '../../../app/src/viewers/session-presentation.js';
import { resolveViewportSource, viewportRegistry } from '../../../app/src/viewers/viewport.js';

const file = (name, content = 'image') => ({
    name,
    mime: 'image/png',
    blob: new Blob([content], { type: 'image/png' }),
});
const view = {
    id: 'reference',
    renderer: { id: 'image.reference', version: 1 },
    source: 'companion',
};
const layout = { version: 1, mode: 'split', views: [view] };
function open(sample) {
    const tabs = new SampleTabStore(),
        key = sampleTabKey(sample);
    tabs.open(key, sample, []);
    return { tabs, key, entry: tabs.get(key) };
}

test('session presentation validates declarative layouts and preserves unknown renderer references', () => {
    const missing = { ...view, renderer: { id: 'future.renderer', version: 3 } };
    const initial = editPresentation(emptyPresentation(), {
        type: 'layout',
        layout: { ...layout, views: [missing] },
    });
    const pinned = editPresentation(initial, {
        type: 'bind-viewport',
        id: view.id,
        source: 'source-a',
    });
    assert.equal(viewportSourceBinding(pinned, view.id), 'source-a');
    assert.deepEqual(validateSessionPresentation(pinned), pinned);
    assert.equal(viewportRegistry.get(missing.renderer), undefined);
    assert.deepEqual(
        editPresentation(pinned, {
            type: 'layout',
            layout: { version: 1, mode: 'single', views: [] },
        }).viewportSources,
        {},
    );
    assert.throws(
        () => validateSessionPresentation({ ...pinned, visibleLayers: ['a'], hiddenLayers: ['a'] }),
        /Conflicting/,
    );
    assert.throws(() => validateSessionPresentation({ ...pinned, trackOrder: ['a', 'a'] }), /keys/);
    assert.throws(
        () =>
            validateSessionPresentation({
                ...pinned,
                trackOrder: Array.from({ length: 512 }, (_, i) => `${i}${'x'.repeat(1000)}`),
            }),
        /256 KiB/,
    );
    assert.throws(
        () =>
            editPresentation(initial, { type: 'bind-viewport', id: 'absent', source: 'source-a' }),
        /Unknown/,
    );
    assert.throws(
        () => editPresentation(initial, { type: 'bind-viewport', id: view.id, source: 'bad id' }),
        /binding/,
    );
    assert.equal(viewportSourceBinding(initial, 'constructor'), undefined);
    const special = editPresentation(initial, {
        type: 'layout',
        layout: { ...layout, views: [{ ...view, id: '__proto__' }] },
    });
    const binding = editPresentation(special, {
        type: 'bind-viewport',
        id: '__proto__',
        source: 'source-b',
    });
    assert.equal(viewportSourceBinding(binding, '__proto__'), 'source-b');
    assert.equal(Object.getPrototypeOf(binding.viewportSources), Object.prototype);
});

test('presentation and annotations share a transaction history without replacing source assets', async () => {
    const sample = file('a.png');
    const { tabs, key, entry } = open(sample);
    const layer = layerPreferenceKey('standalone', 'sample.source', 'media');
    const track = trackPreferenceKey(trackOwnerKey('standalone', 'annotations'), 'source');
    const annotation = {
        id: 'a',
        label: 'Point',
        assetHash: await hashBlob(sample.blob),
        geometry: { type: 'point', points: [[0.1, 0.2]] },
    };
    tabs.editPresentation(key, { type: 'layout', layout });
    tabs.commit(key, [annotation]);
    tabs.editPresentation(key, { type: 'layer', key: layer, visible: false });
    tabs.editPresentation(key, { type: 'tracks-visible', keys: [track], visible: false });
    assert.equal(entry.sample, sample);
    assert.equal(entry.revision, 0);
    assert.equal(tabs.dirty(key), true);
    assert.equal(presentationLayerVisible(entry.presentation, layer), false);
    assert.deepEqual(entry.presentation.hiddenTracks, [track]);
    tabs.step(key, 'undo');
    assert.deepEqual(entry.presentation.hiddenTracks, []);
    tabs.step(key, 'undo');
    assert.equal(presentationLayerVisible(entry.presentation, layer), undefined);
    tabs.step(key, 'undo');
    assert.deepEqual(entry.items, []);
    assert.deepEqual(entry.presentation.layout, layout);
    tabs.step(key, 'undo');
    assert.equal(tabs.dirty(key), false);
    for (let i = 0; i < 4; i++) tabs.step(key, 'redo');
    assert.deepEqual(entry.items, [annotation]);
    assert.deepEqual(entry.presentation.hiddenTracks, [track]);
    const snapshot = entry.presentation;
    tabs.editPresentation(key, { type: 'layer', key: layer, visible: true });
    tabs.markSaved(key, sample, entry.items, undefined, snapshot);
    assert.equal(tabs.dirty(key), true);
    tabs.step(key, 'undo');
    assert.equal(tabs.dirty(key), false);
    const current = entry.presentation;
    tabs.editPresentation(key, { type: 'layer', key: layer, visible: false });
    assert.equal(entry.presentation, current);
});

test('standalone promotion transfers per-source preferences and is one reversible structural transaction', async () => {
    const sample = file('a.png'),
        { tabs, key, entry } = open(sample);
    const layer = layerPreferenceKey('standalone', 'sample.annotations', 'point');
    const track = trackPreferenceKey(trackOwnerKey('standalone', 'annotations'), 'geometry:point');
    tabs.editPresentation(key, { type: 'layer', key: layer, visible: false });
    tabs.editPresentation(key, { type: 'track-order', keys: [track] });
    const baseline = entry.presentation;
    await tabs.edit(key, { type: 'add', files: [file('b.png')] });
    const [a, b] = sourceCollection(entry.sample).sources;
    assert.equal(
        presentationLayerVisible(
            entry.presentation,
            layerPreferenceKey(a.ref.instanceId, 'sample.annotations', 'point'),
        ),
        false,
    );
    assert.equal(
        presentationLayerVisible(
            entry.presentation,
            layerPreferenceKey(b.ref.instanceId, 'sample.annotations', 'point'),
        ),
        undefined,
    );
    assert.deepEqual(entry.presentation.trackOrder, [
        trackPreferenceKey(trackOwnerKey(a.ref.instanceId, 'annotations'), 'geometry:point'),
    ]);
    tabs.step(key, 'undo');
    assert.equal(entry.presentation, baseline);
    assert.equal(entry.sample, sample);
    tabs.step(key, 'redo');
    assert.equal(sourceCollection(entry.sample).sources.length, 2);
});

test('pinned companion selection is independent of active source and retains missing references', async () => {
    const root = await createSourceCollection([file('a.png'), file('b.png')]);
    const { tabs, key, entry } = open(root),
        [a, b] = sourceCollection(root).sources;
    const descriptor = viewportRegistry.get(view.renderer);
    tabs.editPresentation(key, { type: 'layout', layout });
    assert.throws(
        () =>
            tabs.editPresentation(key, {
                type: 'bind-viewport',
                id: view.id,
                source: 'not-in-session',
            }),
        /not in this session/,
    );
    tabs.editPresentation(key, { type: 'bind-viewport', id: view.id, source: b.ref.instanceId });
    assert.equal(resolveViewportSource(view, a.sample, descriptor, b.ref.instanceId), b.sample);
    assert.equal(resolveViewportSource(view, b.sample, descriptor, b.ref.instanceId), b.sample);
    assert.equal(resolveViewportSource(view, b.sample, descriptor), a.sample);
    await tabs.edit(key, { type: 'remove', id: b.ref.instanceId });
    assert.equal(viewportSourceBinding(entry.presentation, view.id), b.ref.instanceId);
    assert.equal(
        resolveViewportSource(view, entry.sample, descriptor, b.ref.instanceId),
        undefined,
    );
    tabs.step(key, 'undo');
    assert.equal(
        resolveViewportSource(view, entry.sample, descriptor, b.ref.instanceId).name,
        'b.png',
    );
});

test('version 4 archives preserve portable display settings and independent sessions', async () => {
    const root = await createSourceCollection([file('a.png'), file('b.png')]);
    const { tabs, key, entry } = open(root),
        [, b] = sourceCollection(root).sources;
    tabs.editPresentation(key, { type: 'layout', layout });
    tabs.editPresentation(key, { type: 'bind-viewport', id: view.id, source: b.ref.instanceId });
    const track = trackPreferenceKey(trackOwnerKey(b.ref.instanceId, 'annotations'), 'source');
    tabs.editPresentation(key, { type: 'tracks-visible', keys: [track], visible: false });
    tabs.editPresentation(key, { type: 'track-order', keys: [track] });
    const row = await createViewerSession(root, [], 'Collection', undefined, entry.presentation);
    assert.equal(row.viewer.version, 8);
    const reopened = await viewerSessionSample(await unpackSession(await packSession(row)));
    assert.deepEqual(reopened.viewerPresentation, entry.presentation);
    const second = sampleTabKey(reopened);
    tabs.open(second, reopened, []);
    assert.equal(tabs.dirty(second), false);
    tabs.editPresentation(second, { type: 'tracks-visible', keys: [track], visible: true });
    assert.deepEqual(tabs.get(second).presentation.hiddenTracks, []);
    assert.deepEqual(entry.presentation.hiddenTracks, [track]);
    const broken = structuredClone(row);
    broken.viewer.version = 3;
    await assert.rejects(validateViewerSession(broken), /manifest/);
    const single = await viewerSessionSample(
        await unpackSession(
            await packSession(
                await createViewerSession(
                    file('one.png'),
                    [],
                    'Single',
                    undefined,
                    emptyPresentation(),
                ),
            ),
        ),
    );
    assert.deepEqual(single.viewerPresentation, emptyPresentation());
    assert.equal(single.viewerSources, undefined);
    const native = {
        id: 'native',
        name: 'Native',
        createdAt: new Date().toISOString(),
        events: [],
        regions: [],
        media: single.blob,
    };
    const attached = await attachViewerData(native, single, []);
    assert.equal(attached.viewer.version, 8);
});

test('pending source edits cannot overwrite newly committed session presentation', async () => {
    const { tabs, key, entry } = open(file('a.png'));
    const pending = tabs.edit(key, { type: 'add', files: [file('b.png')] });
    tabs.editPresentation(key, { type: 'layout', layout });
    await assert.rejects(pending, /Session changed/);
    assert.equal(sourceCollection(entry.sample), undefined);
    assert.deepEqual(entry.presentation.layout, layout);
});

test('snapshot selection shares count and unique binary byte budgets with existing layers', async () => {
    const descriptor = (id, hash, bytes) => ({ id, binary: { hash, bytes } });
    const existing = Array.from({ length: 4 }, (_, i) =>
        descriptor(`existing-${i}`, String(i), MAX_SCIENTIFIC_BYTES / 4),
    );
    const candidates = [
        descriptor('oversize', 'new', 1),
        ...Array.from({ length: 40 }, (_, i) =>
            descriptor(`duplicate-${i}`, '0', MAX_SCIENTIFIC_BYTES / 4),
        ),
    ];
    const chosen = await retainArtifactSnapshots(
        candidates,
        async (candidate) => candidate,
        existing,
    );
    assert.equal(chosen.length, MAX_SCIENTIFIC_LAYERS - existing.length);
    assert.ok(chosen.every((layer) => layer.binary.hash === '0'));
    assert.deepEqual(await retainArtifactSnapshots(candidates, async () => undefined), []);
});
