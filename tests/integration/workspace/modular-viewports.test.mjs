// tests/integration/workspace/modular-viewports.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateAnnotations } from '../../../app/src/annotations/document.js';
import {
    annotationRange,
    positionAnnotation,
    projectRecordedAnnotations,
} from '../../../app/src/annotations/editing.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { SessionClock } from '../../../app/src/viewers/session-clock.js';
import { parsePointMap, projectXYZ } from '../../../app/src/viewers/spatial-points.js';
import { validateViewerProfile } from '../../../app/src/viewers/tools.js';
import {
    populatedViewportLayout,
    validateViewportLayout,
    viewportRegistry,
} from '../../../app/src/viewers/viewport.js';

const hash = 'a'.repeat(64),
    recorded = 'b'.repeat(64);
const point = {
    id: 'point',
    assetHash: hash,
    geometry: { type: 'point', points: [[0.2, 0.3]] },
    label: 'target',
};

test('live clock advances without recording and recording boundaries do not reset it', () => {
    let now = 100;
    const clock = new SessionClock(() => now);
    clock.connect();
    now = 350;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 250);
    assert.equal(clock.beginRecording(), 250);
    now = 1000;
    clock.tick();
    assert.equal(clock.snapshot.recordingStartMs, 250);
    assert.equal(clock.snapshot.positionMs, 900);
    clock.media(0, 0);
    assert.equal(clock.snapshot.positionMs, 900);
    now = 950;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 900);
    clock.endRecording();
    assert.equal(clock.snapshot.recordingStartMs, null);
    now = 1200;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 1100);
    clock.reset();
    clock.media(300, 1200);
    assert.equal(clock.snapshot.mode, 'media');
    assert.equal(clock.snapshot.positionMs, 300);
    clock.ordinal(3, 5);
    assert.equal(clock.snapshot.positionMs, 0);
    assert.equal(clock.snapshot.index, 3);
    assert.throws(() => clock.ordinal(6, 5), /ordered/);
});
test('recording projection clips overlapping intervals, excludes pre-record and untimed data, preserves original', () => {
    const input = [
        { ...point, id: 'before', timeMs: 100 },
        { ...point, id: 'span', timeMs: 200, endTimeMs: 800 },
        { ...point, id: 'during', timeMs: 600 },
        { ...point, id: 'after', timeMs: 1500 },
        { ...point, id: 'untimed' },
    ];
    const baseline = structuredClone(input);
    const result = projectRecordedAnnotations(input, hash, recorded, 500, 1000);
    assert.deepEqual(
        result.map((x) => [x.id, annotationRange(x)]),
        [
            ['span', { start: 0, end: 300 }],
            ['during', { start: 100, end: 100 }],
        ],
    );
    assert.ok(result.every((x) => x.assetHash === recorded));
    assert.deepEqual(input, baseline);
    assert.throws(() => projectRecordedAnnotations(input, recorded, hash, 500, 1000), /identity/);
    assert.throws(() => projectRecordedAnnotations(input, hash, recorded, 1000, 500), /bounds/);
});
test('ordered annotation has independent index, validates and survives a session archive', async () => {
    const sample = { name: 'image.png', mime: 'image/png', blob: new Blob(['image']) };
    const annotation = positionAnnotation(
        { ...point, assetHash: await hashBlob(sample.blob), timeMs: 200 },
        4,
    );
    assert.equal(annotation.ordinal, 4);
    assert.equal(annotationRange(annotation), undefined);
    assert.throws(() => positionAnnotation(annotation, -1), /ordered/);
    assert.throws(
        () => validateAnnotations({ version: 1, items: [{ ...annotation, timeMs: 100 }] }),
        /ordinal|ordered/i,
    );
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(await createViewerSession(sample, [annotation], sample.name)),
        ),
    );
    assert.deepEqual(reopened.viewerDraft.items, [annotation]);
});
test('layout validation retains missing module references and enforces unique IDs and bounded layouts', () => {
    const view = {
        id: 'future',
        renderer: { id: 'future.renderer', version: 7 },
        source: 'primary',
    };
    const layout = { version: 1, mode: 'split', views: [view] };
    assert.deepEqual(validateViewportLayout(layout), layout);
    assert.deepEqual(
        validateViewerProfile({ version: 1, tools: ['point'], layout, orderedAnnotations: true }),
        { version: 1, tools: ['point'], layout, orderedAnnotations: true },
    );
    assert.deepEqual(validateViewerProfile({ version: 1, tools: ['point'] }), {
        version: 1,
        tools: ['point'],
    });
    assert.equal(viewportRegistry.get(view.renderer), undefined);
    assert.throws(
        () => validateViewportLayout({ ...layout, mode: 'grid', views: [view, view] }),
        /reference/,
    );
    assert.throws(
        () => validateViewportLayout({ ...layout, views: [view, { ...view, id: 'second' }] }),
        /layout/,
    );
});
test('point-map schema and orthographic projection preserve coordinates; optional modules load independently', async () => {
    const input = {
        version: 1,
        frame: 'laboratory',
        units: 'm',
        points: [
            [0, 0, 0],
            [1, 2, 3],
        ],
    };
    assert.deepEqual(parsePointMap(JSON.stringify(input)), input);
    assert.throws(() => parsePointMap(JSON.stringify({ ...input, units: '' })), /frame, units/);
    assert.throws(
        () => parsePointMap(JSON.stringify({ ...input, points: [[0, 0, null]] })),
        /finite/,
    );
    assert.deepEqual(projectXYZ([1, 2, 3], [0, 0, 0], 0, 0), [1, 2, 3]);
    const points = viewportRegistry.get({ id: 'spatial.points', version: 1 });
    assert.ok(points.supports({ name: 'sample.points.json' }));
    assert.ok(!points.supports({ name: 'image.png' }));
    assert.equal(typeof (await points.load()).mount, 'function');
    assert.equal(
        typeof (await viewportRegistry.get({ id: 'image.reference', version: 1 }).load()).mount,
        'function',
    );
});

test('split and grid modes populate compatible registered viewers without modifying the source or draft', () => {
    const make = (name, mime) => ({ name, mime, blob: new Blob(['source'], { type: mime }) });
    let sequence = 0;
    const id = () => `pane-${++sequence}`;
    const initial = { version: 1, mode: 'single', views: [] };
    for (const sample of [
        make('scene.png', 'image/png'),
        make('figure.svg', 'image/svg+xml'),
        make('document.pdf', 'application/pdf'),
        make('motion.webm', 'video/webm'),
    ]) {
        const before = structuredClone(initial);
        const split = populatedViewportLayout(initial, 'split', sample, id);
        assert.equal(split.mode, 'split');
        assert.equal(split.views.length, 1);
        assert.equal(split.views[0].source, 'primary');
        assert.ok(viewportRegistry.get(split.views[0].renderer).supports(sample, 'primary'));
        assert.deepEqual(validateViewportLayout(split), split);
        const grid = populatedViewportLayout(split, 'grid', sample, id);
        assert.equal(grid.views.length, 3);
        assert.equal(grid.views[0].id, split.views[0].id);
        assert.equal(new Set(grid.views.map((view) => view.id)).size, 3);
        assert.ok(
            grid.views.every((view) =>
                viewportRegistry.get(view.renderer).supports(sample, view.source),
            ),
        );
        assert.deepEqual(validateViewportLayout(grid), grid);
        assert.deepEqual(populatedViewportLayout(grid, 'single', sample, id).views, []);
        assert.deepEqual(initial, before);
    }
    const unavailable = populatedViewportLayout(
        initial,
        'split',
        make('unreadable.bin', 'application/octet-stream'),
        id,
    );
    assert.equal(unavailable.mode, 'split');
    assert.deepEqual(unavailable.views, []);
});
