// tests/integration/sessions/session-management.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { isSnapshot } from '../../../app/src/domains/simulation/contracts.js';
import { resetScenario, stepScenario } from '../../../app/src/domains/simulation/runtime.js';
import { viewport } from '../../../app/src/recipes/packages/lyrelabs.simulation/viewport.js';
import { batchSessionNames } from '../../../app/src/session/batch-names.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import {
    artifactFrameAt,
    readArtifactReplay,
    recordingArtifactSample,
} from '../../../app/src/streaming/artifact-replay.js';
import { appendSummary, newRecording, recordingName } from '../../../app/src/streaming/journal.js';
import {
    encodeObservation,
    OBSERVATION_MIME,
} from '../../../app/src/streaming/observation-codec.js';

const options = {
    replacement: 'Participant',
    prefix: 'Pilot ',
    suffix: ' A',
    numbering: true,
    start: 7,
    digits: 3,
};
test('batch names follow visible selection order and support preserving existing names', () => {
    assert.deepEqual(batchSessionNames(['a', 'b'], options), [
        'Pilot Participant A 007',
        'Pilot Participant A 008',
    ]);
    assert.deepEqual(
        batchSessionNames(['a', 'b'], { ...options, replacement: '', numbering: false }),
        ['Pilot a A', 'Pilot b A'],
    );
    assert.throws(() => batchSessionNames(['a'], { ...options, digits: 0 }), /numbering/);
    assert.throws(() => batchSessionNames(['a'], { ...options, prefix: 'x'.repeat(201) }), /200/);
    assert.equal(
        recordingName({
            ...newRecording([{ id: 'audio', name: 'Audio', kind: 'media', mime: 'audio/webm' }]),
            name: 'Participant 007',
        }),
        'Participant 007',
    );
});
test('editable simulation replay retains recorded frames, timing, source identity and saved annotations', async () => {
    const initial = resetScenario({
        version: 1,
        environment: 'grid-world',
        environmentVersion: 1,
        seed: 42,
        maxSteps: 20,
        config: { width: 4, height: 3, starts: [0], goals: [11], walls: [] },
    });
    const next = stepScenario(initial, 1);
    let manifest = newRecording([
        {
            id: 'outputs',
            name: 'Outputs',
            kind: 'observations',
            mime: OBSERVATION_MIME,
            metadata: { processorId: 'flow', sourceId: 'keyboard' },
        },
    ]);
    const chunks = [];
    const observation = (timeMs, output, artifact) => ({
        processorId: 'flow',
        sourceId: 'keyboard',
        sequence: chunks.length,
        timeMs,
        sourceHash: 'a'.repeat(64),
        sourceMime: 'application/json',
        format: 'text',
        runId: `run-${chunks.length}`,
        output,
        artifact,
    });
    const selected = observation(100, 'study.snapshot', {
        type: 'simulation.snapshot',
        value: initial,
    });
    for (const row of [
        selected,
        observation(100, 'score', { type: 'number', value: 1 }),
        observation(400, 'study.snapshot', { type: 'simulation.snapshot', value: next }),
    ]) {
        const blob = await encodeObservation(row);
        const chunk = {
            trackId: 'outputs',
            sequence: chunks.length,
            startMs: row.timeMs,
            endMs: row.timeMs,
            blob,
            hash: await hashBlob(blob),
        };
        manifest = appendSummary(manifest, chunk);
        chunks.push(chunk);
    }
    manifest = { ...manifest, state: 'complete' };
    const store = { read: async (_id, _track, index) => chunks[index] };
    const sample = await recordingArtifactSample(store, manifest, 'outputs', selected);
    assert(viewport.supports(sample));
    assert.equal(sample.viewerStaticDurationMs, 400);
    const replay = await readArtifactReplay(sample.blob, 'simulation.snapshot', isSnapshot);
    assert.deepEqual(
        replay.frames.map((f) => f.timeMs),
        [100, 400],
    );
    assert.equal(artifactFrameAt(replay.frames, 99), undefined);
    assert.deepEqual(artifactFrameAt(replay.frames, 250).value, initial);
    assert.deepEqual(artifactFrameAt(replay.frames, 400).value, next);
    const item = {
        id: 'test-note',
        assetHash: await hashBlob(sample.blob),
        geometry: { type: 'interval', startMs: 100, endMs: 400 },
        label: 'test',
    };
    const reopened = await viewerSessionSample(await createViewerSession(sample, [item]));
    assert.equal(reopened.viewerStaticDurationMs, 400);
    assert.deepEqual(reopened.viewerDraft.items, [item]);
    const bad = chunks[0];
    chunks[0] = { ...bad, blob: new Blob(['corrupt']) };
    await assert.rejects(recordingArtifactSample(store, manifest, 'outputs', selected), /corrupt/);
});

test('recorded output annotation commands persist on the original stream without changing captured tracks', async () => {
    const { recordingReviewSource, recordingReviewHash, replaceReviewLayer } = await import(
        '../../../app/src/streaming/review-annotations.js'
    );
    const { applyViewportEdit } = await import('../../../app/src/viewers/viewport-editing.js');
    const track = {
        id: 'outputs',
        name: 'Outputs',
        kind: 'observations',
        mime: OBSERVATION_MIME,
        metadata: { processorId: 'flow', sourceId: 'keyboard' },
    };
    const recording = { ...newRecording([track]), state: 'complete' };
    Object.assign(recording.tracks[0], { chunks: 2, bytes: 100, firstMs: 0, lastMs: 1200 });
    const stream = JSON.stringify(['flow', 'keyboard', 'study.snapshot']);
    const source = recordingReviewSource(recording.id, track.id, stream);
    const hash = await recordingReviewHash(recording.id, track.id, stream);
    assert.equal(await hashBlob(source.blob), hash);
    assert.notEqual(
        await recordingReviewHash(
            recording.id,
            track.id,
            JSON.stringify(['flow', 'keyboard', 'other']),
        ),
        hash,
    );
    const added = applyViewportEdit(source, source, hash, [], {
        type: 'add',
        draft: {
            geometry: {
                type: 'box',
                points: [
                    [0.2, 0.2],
                    [0.5, 0.5],
                ],
            },
            label: 'Stimulus',
            timeMs: 500,
        },
    });
    const saved = replaceReviewLayer(
        recording,
        { trackId: track.id, stream, items: added },
        [],
        hash,
    );
    assert.deepEqual(saved.tracks, recording.tracks);
    assert.equal(recording.reviewAnnotations, undefined);
    const reopened = JSON.parse(JSON.stringify(saved));
    assert.deepEqual(reopened.reviewAnnotations[0].items, JSON.parse(JSON.stringify(added)));
    const changed = applyViewportEdit(source, source, hash, added, {
        type: 'replace',
        before: added[0],
        after: { ...added[0], label: 'Reviewed' },
    });
    const updated = replaceReviewLayer(
        reopened,
        { trackId: track.id, stream, items: changed },
        added,
        hash,
    );
    assert.equal(updated.reviewAnnotations[0].items[0].label, 'Reviewed');
    assert.throws(
        () => replaceReviewLayer(updated, { trackId: track.id, stream, items: [] }, added, hash),
        /changed/,
    );
    assert.throws(
        () =>
            replaceReviewLayer(
                updated,
                { trackId: track.id, stream, items: [{ ...changed[0], timeMs: 2000 }] },
                changed,
                hash,
            ),
        /time axis/,
    );
    assert.deepEqual(
        replaceReviewLayer(updated, { trackId: track.id, stream, items: [] }, changed, hash)
            .reviewAnnotations,
        [],
    );
});

test('recording track cuts are persistent, merged, bounded, reversible and preserve other tracks', async () => {
    const { newRecording } = await import('../../../app/src/streaming/journal.js');
    const { replaceReviewCuts, reviewTrackCoverage, recordingCutAt } = await import(
        '../../../app/src/streaming/review-annotations.js'
    );
    const raw = {
        ...newRecording([
            { id: 'scene', name: 'Scene', kind: 'observations', mime: 'application/json' },
            { id: 'input', name: 'Input', kind: 'packets', mime: 'application/json' },
        ]),
        state: 'complete',
    };
    for (const t of raw.tracks)
        Object.assign(t, { chunks: 20, bytes: 123, firstMs: 0, lastMs: 1000 });
    const edited = replaceReviewCuts(
        raw,
        [
            { trackId: 'scene', start: 200, end: 400 },
            { trackId: 'scene', start: 350, end: 500 },
            { trackId: 'scene', start: 900, end: 1200 },
        ],
        [],
    );
    assert.deepEqual(edited.reviewCuts, [
        { trackId: 'scene', start: 200, end: 500 },
        { trackId: 'scene', start: 900, end: 1000 },
    ]);
    assert.deepEqual(reviewTrackCoverage(raw.tracks[0], edited.reviewCuts), [
        { start: 0, end: 200 },
        { start: 500, end: 900 },
    ]);
    assert.deepEqual(reviewTrackCoverage(raw.tracks[1], edited.reviewCuts), [
        { start: 0, end: 1000 },
    ]);
    assert.deepEqual(reviewTrackCoverage(raw.tracks[0], edited.reviewCuts, 50), [
        { start: 50, end: 250 },
        { start: 550, end: 950 },
    ]);
    assert(recordingCutAt(edited.reviewCuts, 'scene', 300));
    assert(!recordingCutAt(edited.reviewCuts, 'scene', 500));
    assert.deepEqual(raw.tracks, edited.tracks);
    assert.equal(raw.reviewCuts, undefined);
    assert.throws(() => replaceReviewCuts(edited, [], []), /changed/);
    assert.throws(
        () => replaceReviewCuts(raw, [{ trackId: 'absent', start: 0, end: 1 }], []),
        /Unknown/,
    );
    const restored = replaceReviewCuts(JSON.parse(JSON.stringify(edited)), [], edited.reviewCuts);
    assert.deepEqual(restored.reviewCuts, []);
});

test('recorded bounding box markers can be extended and cut into independent retained fragments', async () => {
    const { newRecording } = await import('../../../app/src/streaming/journal.js');
    const { recordingReviewHash, replaceReviewLayer } = await import(
        '../../../app/src/streaming/review-annotations.js'
    );
    const { retimeAnnotation } = await import('../../../app/src/annotations/editing.js');
    const { editTimelineRanges, partitionAnnotationRange } = await import(
        '../../../app/src/viewers/timeline-ranges.js'
    );
    const recording = {
        ...newRecording([
            { id: 'scene', name: 'Scene', kind: 'observations', mime: 'application/json' },
        ]),
        state: 'complete',
    };
    Object.assign(recording.tracks[0], { chunks: 20, bytes: 100, firstMs: 0, lastMs: 1000 });
    const stream = JSON.stringify(['flow', 'keyboard', 'snapshot']),
        hash = await recordingReviewHash(recording.id, 'scene', stream);
    const item = {
        id: 'annotation',
        assetHash: hash,
        geometry: {
            type: 'box',
            points: [
                [0.3, 0.4],
                [0.6, 0.7],
            ],
        },
        label: 'Bounding box',
        timeMs: 200,
    };
    const point = replaceReviewLayer(
        recording,
        { trackId: 'scene', stream, items: [item] },
        [],
        hash,
    );
    const [left] = editTimelineRanges([{ id: item.id, start: 200, end: 200 }], -100, 'start', 1000);
    const [right] = editTimelineRanges([left], 600, 'end', 1000);
    const extended = retimeAnnotation(item, right.start, right.end);
    const expanded = replaceReviewLayer(
        point,
        { trackId: 'scene', stream, items: [extended] },
        [item],
        hash,
    );
    const parts = partitionAnnotationRange(
        { start: 100, end: 800 },
        [{ start: 300, end: 500 }],
        false,
    ).retained.map((range, i) => ({
        ...retimeAnnotation(extended, range.start, range.end),
        id: `annotation-${i}`,
    }));
    const clipped = replaceReviewLayer(
        expanded,
        { trackId: 'scene', stream, items: parts },
        [extended],
        hash,
    );
    assert.deepEqual(
        clipped.reviewAnnotations[0].items.map((a) => [a.timeMs, a.endTimeMs]),
        [
            [100, 300],
            [500, 800],
        ],
    );
    assert.deepEqual(clipped.tracks, recording.tracks);
    assert.ok(
        clipped.reviewAnnotations[0].items.every(
            (a) => JSON.stringify(a.geometry) === JSON.stringify(item.geometry),
        ),
    );
});
