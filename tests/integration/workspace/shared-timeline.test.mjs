// tests/integration/workspace/shared-timeline.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    duplicateAnnotationStream,
    shiftAnnotationStream,
} from '../../../app/src/annotations/streams.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import {
    captureTimingAttachment,
    mediaExtent,
    readCaptureTiming,
} from '../../../app/src/media/capture-timing.js';
import {
    retimeFixations,
    reviewedFixations,
    setFixationTiming,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/fixation-timing.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { editTimelineRanges } from '../../../app/src/viewers/timeline-ranges.js';
import { viewportRegistry } from '../../../app/src/viewers/viewport.js';

const ranges = [
    { id: 'a', start: 1000, end: 3000 },
    { id: 'b', start: 4000, end: 5000 },
];
test('group drag retains relative distances; trimming and ordinal positions share the range contract', () => {
    assert.deepEqual(editTimelineRanges(ranges, 8000, 'move', 6000), [
        { id: 'a', start: 2000, end: 4000 },
        { id: 'b', start: 5000, end: 6000 },
    ]);
    assert.equal(editTimelineRanges(ranges, -8000, 'move', 6000)[1].start, 3000);
    assert.deepEqual(editTimelineRanges([{ id: 'p', start: 1000, end: 1000 }], 2000, 'end', 6000), [
        { id: 'p', start: 1000, end: 3000 },
    ]);
    assert.equal(
        editTimelineRanges([{ id: 'p', start: 1, end: 1 }], 1.6, 'move', 4, true)[0].start,
        3,
    );
    assert.deepEqual(editTimelineRanges([{ id: 'p', start: 1, end: 1 }], 1, 'end', 4, true), [
        { id: 'p', start: 1, end: 2 },
    ]);
});
test('duplicated annotation stream retains original asset, labels and relative timings through archive', async () => {
    const sample = { name: 'video.webm', mime: 'video/webm', blob: new Blob(['media']) };
    const assetHash = await hashBlob(sample.blob);
    const items = ranges.map((r) => ({
        id: r.id,
        label: r.id,
        assetHash,
        geometry: {
            type: 'box',
            points: [
                [0.1, 0.1],
                [0.3, 0.3],
            ],
        },
        timeMs: r.start,
        endTimeMs: r.end,
    }));
    let i = 0;
    const copies = duplicateAnnotationStream(
        items,
        2000,
        'time',
        10000,
        'Bounding box',
        () => `copy${++i}`,
    );
    assert.equal(copies[0].streamId, copies[1].streamId);
    assert.notEqual(copies[0].id, items[0].id);
    assert.equal(copies[1].timeMs, 5000);
    assert.equal(copies[0].assetHash, assetHash);
    assert.equal(shiftAnnotationStream(copies, -1000, 'time', 10000)[0].timeMs, 1000);
    assert.throws(() => shiftAnnotationStream(copies, 10000, 'time', 10000), /outside/);
    assert.equal(items[0].timeMs, 1000);
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(
                await createViewerSession(sample, [...items, ...copies], sample.name),
            ),
        ),
    );
    assert.deepEqual(reopened.viewerDraft.items, [...items, ...copies]);
});
test('recording duration estimate is hash-bound; native or decoded duration takes precedence', async () => {
    const sample = { name: 'capture.webm', mime: 'video/webm', blob: new Blob(['some video']) };
    const attachment = await captureTimingAttachment(sample, 7250);
    assert.equal(await readCaptureTiming({ ...sample, attachments: [attachment] }), 7.25);
    assert.equal(
        await readCaptureTiming({
            ...sample,
            blob: new Blob(['different']),
            attachments: [attachment],
        }),
        undefined,
    );
    assert.equal(mediaExtent(Infinity, 0, 7, 7.25), 7);
    assert.equal(mediaExtent(NaN, 0, 0, 7.25), 7.25);
    assert.equal(mediaExtent(8, 9, 7, 7.25), 8);
    assert.equal(mediaExtent(NaN, 0, 0, 0), 0);
});
test('scanpath retiming is a reversible review projection; raw fixations and semantic edits are retained', () => {
    const events = [
        { id: 'a', timestamp: 1100, duration: 2000 },
        { id: 'b', timestamp: 4100, duration: 1000 },
    ];
    const session = { events, edits: [{ fixationId: 'a', label: 'reviewed' }] };
    const before = structuredClone(events);
    const old = retimeFixations(session, [{ id: 'a', start: 5000, end: 5800 }], 6000, 100);
    assert.deepEqual(
        reviewedFixations(session, events).map((e) => [e.id, e.timestamp, e.duration]),
        [
            ['b', 4100, 1000],
            ['a', 5100, 800],
        ],
    );
    assert.deepEqual(events, before);
    assert.equal(session.edits[0].label, 'reviewed');
    assert.throws(() => retimeFixations(session, [{ id: 'a', start: 7000, end: 8000 }], 6000, 100));
    setFixationTiming(session, old);
    assert.deepEqual(reviewedFixations(session, events), before);
    assert.deepEqual(session.edits, [{ fixationId: 'a', label: 'reviewed' }]);
});
test('cuboid scene is optional and available for a non-point-map source through descriptors', () => {
    const descriptor = viewportRegistry.get({ id: 'spatial.cuboids', version: 1 });
    assert.ok(descriptor.autoForAnnotations.includes('box3d'));
    assert.equal(descriptor.supports({ name: 'video.webm' }), true);
    assert.equal(descriptor.supports({ name: 'pilot.points.json' }), false);
    assert.equal(descriptor.canReplacePrimary, false);
});
