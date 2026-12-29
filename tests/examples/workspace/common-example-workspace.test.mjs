// tests/examples/workspace/common-example-workspace.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    clearFlowSample,
    selectedFlowSample,
    selectedRecording,
    selectFlowSample,
    selectRecording,
} from '../../../app/src/flows/sample.js';
import { packSession } from '../../../app/src/session/archive.js';
import { openWorkspaceExample } from '../../../app/src/session/library-operations.js';
import { attachViewerData } from '../../../app/src/session/viewer-session.js';
import { WorkspaceRuntimes } from '../../../app/src/workspace/runtime.js';
import { workspaceExamples } from '../../../app/src/workspace/state/example-catalog.js';

const example = {
    id: 'example',
    title: 'Example',
    description: 'A source',
    category: 'Image',
    contents: [],
    thumbnail: 'image.png',
    asset: 'image.png',
    mime: 'image/png',
    kind: 'stimulus',
};
const sample = {
    name: 'Selected source',
    mime: 'image/png',
    blob: new Blob(['source'], { type: 'image/png' }),
};

test('example discovery namespaces identities and honors runtime filtering without activation', async () => {
    const runtimes = [
        { id: 'a', version: 1, examples: [example] },
        { id: 'b', version: 2, examples: [example] },
    ];
    assert.deepEqual(
        workspaceExamples(runtimes).map((e) => e.id),
        ['a@1:example', 'b@2:example'],
    );
    assert.deepEqual(
        workspaceExamples(runtimes, (id) => id === 'b').map((e) => e.id),
        ['b@2:example'],
    );
    assert.deepEqual(workspaceExamples([]), []);
    assert.throws(
        () => workspaceExamples([{ id: 'a', version: 1, examples: [example, example] }]),
        /Duplicate/,
    );
    const { projectCatalogue, initialTasks } = await import('../../../app/src/projects/tasks.js');
    const visible = projectCatalogue(initialTasks('vision', ['attention'])).resolve({
        selected: initialTasks('vision', ['attention']).enabled,
    });
    const runtimesByScope = [
        {
            id: 'attention',
            version: 1,
            workspace: { classifications: ['attention'] },
            examples: [example],
        },
        {
            id: 'other',
            version: 1,
            workspace: { classifications: ['genomics'] },
            examples: [example],
        },
    ];
    assert.deepEqual(
        workspaceExamples(runtimesByScope, (_, runtime) =>
            runtime.workspace.classifications.some((c) => visible.has(c)),
        ).map((e) => e.id),
        ['attention@1:example'],
    );
});

test('headless preparation does not consume explicit presenter activation', async () => {
    const calls = [];
    const registry = new WorkspaceRuntimes([
        {
            id: 'sample',
            version: 1,
            name: 'Sample',
            roles: [],
            async prepareWorkspace() {
                calls.push('prepare');
            },
            async initialize(mode) {
                calls.push(mode);
            },
        },
    ]);
    await registry.prepare('sample', 1);
    assert.equal(registry.state('sample', 1), 'idle');
    await registry.activate('sample', 1);
    assert.deepEqual(calls, ['prepare', 'explicit']);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(registry.prepare('sample', 1, abort.signal), { name: 'AbortError' });
    assert.deepEqual(calls, ['prepare', 'explicit']);
});

test('a stimulus opens using its original bytes and a changed sample or recording cancels publication', async () => {
    clearFlowSample();
    try {
        await openWorkspaceExample(
            example,
            () => true,
            async () => new Response('original'),
        );
        assert.equal(selectedFlowSample().name, 'Example');
        assert.equal(selectedFlowSample().mime, 'image/png');
        assert.equal(await selectedFlowSample().blob.text(), 'original');
        await assert.rejects(
            openWorkspaceExample(
                example,
                () => true,
                async () => {
                    selectFlowSample(sample);
                    return new Response('late');
                },
            ),
            /source changed/,
        );
        assert.equal(selectedFlowSample(), sample);
        clearFlowSample();
        const recording = { id: 'recording', state: 'ready' };
        await assert.rejects(
            openWorkspaceExample(
                example,
                () => true,
                async () => {
                    selectRecording(recording);
                    return new Response('late');
                },
            ),
            /source changed/,
        );
        assert.equal(selectedRecording(), recording);
        await assert.rejects(
            openWorkspaceExample(
                example,
                () => false,
                async () => assert.fail('canceled load fetched'),
            ),
            /source changed/,
        );
    } finally {
        clearFlowSample();
    }
});

test('a generic viewer archive opens through the gallery without activating a scientific presenter', async () => {
    clearFlowSample();
    try {
        const row = await attachViewerData(
            {
                id: crypto.randomUUID(),
                kind: 'viewer-session',
                name: 'Original',
                createdAt: new Date().toISOString(),
                media: sample.blob,
            },
            sample,
            [],
        );
        const blob = await packSession(row);
        await openWorkspaceExample(
            { ...example, kind: 'session', mime: 'application/zip' },
            () => true,
            async () => new Response(blob),
        );
        assert.equal(selectedFlowSample().name, sample.name);
        assert.equal(await selectedFlowSample().blob.text(), 'source');
        assert.deepEqual(selectedFlowSample().viewerDraft.items, []);
    } finally {
        clearFlowSample();
    }
});

test('static annotation playback uses the source clock, pauses on a seek, and never changes evidence coordinates', async () => {
    const { SessionClock } = await import('../../../app/src/viewers/session-clock.js');
    const { annotationVisibleAt } = await import('../../../app/src/annotations/editing.js');
    let now = 0;
    const clock = new SessionClock(() => now);
    const annotation = {
        geometry: { type: 'point', points: [[0.1, 0.2]] },
        timeMs: 200,
        endTimeMs: 700,
    };
    clock.media(0, 1000);
    clock.startPlayback();
    now = 300;
    clock.tick();
    assert.equal(clock.snapshot.timeSpace, 'source');
    assert.equal(annotationVisibleAt(annotation, clock.snapshot.positionMs), true);
    clock.media(800, 1000);
    now = 900;
    clock.tick();
    assert.equal(clock.snapshot.playing, false);
    assert.equal(clock.snapshot.positionMs, 800);
    assert.equal(annotationVisibleAt(annotation, clock.snapshot.positionMs), false);
    clock.seekPlayback(0);
    clock.startPlayback();
    now = 1900;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 1000);
    assert.equal(clock.snapshot.playing, false);
    assert.deepEqual(annotation.geometry.points, [[0.1, 0.2]]);
});

test('static source duration and generic cumulative point history survive portable save, reopen and source composition', async () => {
    const { staticReviewExtent, pointHistoryTracks, pointHistoryPaths, reviewAnnotationVisible } =
        await import('../../../app/src/viewers/static-review.js');
    const { createViewerSession, viewerSessionSample } = await import(
        '../../../app/src/session/viewer-session.js'
    );
    const { unpackSession } = await import('../../../app/src/session/archive.js');
    const { emptyPresentation, validateSessionPresentation } = await import(
        '../../../app/src/viewers/session-presentation.js'
    );
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const { composeSourceCollection } = await import(
        '../../../app/src/session/source-collection.js'
    );
    const { editAnnotationTrack } = await import('../../../app/src/session/annotation-tracks.js');
    const hash = await hashBlob(sample.blob),
        id = 'history';
    const points = [
        {
            id: crypto.randomUUID(),
            assetHash: hash,
            streamId: id,
            streamName: 'Observations',
            geometry: { type: 'point', points: [[0.2, 0.3]] },
            label: 'First',
            timeMs: 100,
            endTimeMs: 150,
        },
        {
            id: crypto.randomUUID(),
            assetHash: hash,
            streamId: id,
            streamName: 'Observations',
            geometry: { type: 'point', points: [[0.8, 0.7]] },
            label: 'Second',
            timeMs: 200,
        },
    ];
    const presentation = validateSessionPresentation({
        ...emptyPresentation(),
        annotationTracks: [{ source: 'standalone', id, name: 'Observations', pointHistory: true }],
    });
    const source = {
        ...sample,
        viewerStaticDurationMs: 750,
        viewerDraft: { version: 1, items: points },
        viewerPresentation: presentation,
    };
    const reopened = await viewerSessionSample(
        await unpackSession(await packSession(await createViewerSession(source, points))),
    );
    assert.equal(staticReviewExtent(reopened, 10000), 750);
    assert.equal(staticReviewExtent(reopened, 10000, 900), 900);
    const tracks = pointHistoryTracks(reopened.viewerPresentation, 'standalone');
    assert.deepEqual(tracks, [id]);
    assert.equal(reviewAnnotationVisible(points[0], 199, tracks), true);
    assert.equal(reviewAnnotationVisible(points[1], 199, tracks), false);
    assert.deepEqual(pointHistoryPaths(points, 199, tracks), []);
    assert.deepEqual(pointHistoryPaths(points, 200, tracks)[0].points, [
        [0.2, 0.3],
        [0.8, 0.7],
    ]);
    assert.deepEqual(
        pointHistoryPaths([...points.slice(0, 1), { ...points[1], page: 2 }], 200, tracks),
        [],
    );
    assert.deepEqual(
        pointHistoryPaths(
            [...points.slice(0, 1), { ...points[1], sourceInstanceId: crypto.randomUUID() }],
            200,
            tracks,
        ),
        [],
    );
    assert.equal(reviewAnnotationVisible(points[0], 199, []), false);
    const renamed = editAnnotationTrack(source, source, hash, points, presentation, {
        type: 'rename',
        id,
        name: 'New name',
    });
    assert.equal(renamed.presentation.annotationTracks[0].pointHistory, true);
    const disabled = editAnnotationTrack(source, source, hash, points, renamed.presentation, {
        type: 'point-history',
        id,
        enabled: false,
    });
    assert.deepEqual(pointHistoryTracks(disabled.presentation, 'standalone'), []);
    assert.throws(
        () =>
            validateSessionPresentation({
                ...presentation,
                annotationTracks: [{ source: 'standalone', id, name: 'Bad', pointHistory: 'yes' }],
            }),
        /history/,
    );
    await assert.rejects(
        createViewerSession({ ...source, viewerStaticDurationMs: -1 }, points),
        /static duration/,
    );
    const other = {
        name: 'other.txt',
        mime: 'text/plain',
        blob: new Blob(['different'], { type: 'text/plain' }),
    };
    const collection = await composeSourceCollection([{ sample: source }, { sample: other }]);
    assert.equal(collection.viewerStaticDurationMs, 750);
    assert.deepEqual(
        pointHistoryTracks(collection.viewerPresentation, collection.viewerSources[0].instanceId),
        [id],
    );
    await assert.rejects(
        composeSourceCollection([{ sample: other }, { sample: source }]),
        /cannot be combined/,
    );
});

test('generic track color and bounded point history remain portable and source scoped', async () => {
    const { prunedHistoryIds, annotationTrackStyles, pointHistoryPaths, pointHistoryTracks } =
        await import('../../../app/src/viewers/static-review.js');
    const { validateSessionPresentation, emptyPresentation } = await import(
        '../../../app/src/viewers/session-presentation.js'
    );
    const { createViewerSession, viewerSessionSample } = await import(
        '../../../app/src/session/viewer-session.js'
    );
    const { unpackSession } = await import('../../../app/src/session/archive.js');
    const { hashBlob } = await import('../../../app/src/data/assets.js');
    const { editAnnotationTrack } = await import('../../../app/src/session/annotation-tracks.js');
    const hash = await hashBlob(sample.blob),
        id = 'tail';
    const points = [0, 1, 2, 3, 4].map((i) => ({
        id: crypto.randomUUID(),
        assetHash: hash,
        streamId: id,
        streamName: 'Tail',
        geometry: { type: 'point', points: [[i / 5, 0.3]] },
        label: `Point ${i}`,
        timeMs: i * 100,
    }));
    const state = validateSessionPresentation({
        ...emptyPresentation(),
        reviewPositionMs: 350,
        annotationTracks: [
            {
                source: 'standalone',
                id,
                name: 'Tail',
                pointHistory: true,
                color: '#123456',
                pointHistoryLimit: 2,
            },
        ],
    });
    const source = { ...sample, viewerStaticDurationMs: 500, viewerPresentation: state };
    const reopened = await viewerSessionSample(
        await unpackSession(await packSession(await createViewerSession(source, points))),
    );
    assert.equal(reopened.viewerPresentation.reviewPositionMs, 350);
    const styles = annotationTrackStyles(reopened.viewerPresentation, 'standalone');
    assert.equal(styles[0].color, '#123456');
    const pruned = prunedHistoryIds(points, 350, styles);
    assert.deepEqual(
        [...pruned],
        points.slice(0, 2).map((a) => a.id),
    );
    assert.deepEqual(
        pointHistoryPaths(
            points.filter((a) => !pruned.has(a.id)),
            350,
            pointHistoryTracks(state, 'standalone'),
        )[0].points,
        [
            [0.4, 0.3],
            [0.6, 0.3],
        ],
    );
    assert.equal(
        prunedHistoryIds(
            points.map((a, i) => ({ ...a, page: i + 1 })),
            350,
            styles,
        ).size,
        0,
    );
    assert.equal(prunedHistoryIds(points, 350, annotationTrackStyles(state, 'other')).size, 0);
    const { pointHistoryMarkers } = await import('../../../app/src/viewers/static-review.js');
    const marks = pointHistoryMarkers(points, 350, pointHistoryTracks(state, 'standalone'), styles);
    assert.deepEqual(
        marks.map((m) => m.ordinal),
        [3, 4],
    );
    assert.deepEqual(
        marks.map((m) => m.position),
        [
            [0.4, 0.3],
            [0.6, 0.3],
        ],
    );
    assert.deepEqual(
        pointHistoryMarkers(points, 99, pointHistoryTracks(state, 'standalone'), styles),
        [
            {
                key: `${JSON.stringify([hash, undefined, 1, id])}:${points[0].id}`,
                streamId: id,
                annotationId: points[0].id,
                position: [0, 0.3],
                ordinal: 1,
            },
        ],
    );
    assert.equal(
        pointHistoryMarkers(
            points.map((a, i) => ({ ...a, page: i + 1 })),
            350,
            pointHistoryTracks(state, 'standalone'),
            styles,
        ).length,
        4,
    );

    assert.deepEqual(reopened.viewerDraft.items, points);
    const changed = editAnnotationTrack(source, source, hash, points, state, {
        type: 'track-style',
        id,
        color: '#abcdef',
        pointHistoryLimit: 4,
    });
    assert.equal(changed.presentation.annotationTracks[0].pointHistoryLimit, 4);
    assert.deepEqual(changed.items, points);
    assert.throws(
        () =>
            editAnnotationTrack(source, source, hash, points, state, {
                type: 'track-style',
                id,
                color: 'red',
            }),
        /color/,
    );
    assert.throws(
        () =>
            editAnnotationTrack(source, source, hash, points, state, {
                type: 'track-style',
                id,
                pointHistoryLimit: 0,
            }),
        /history limit/,
    );
});
