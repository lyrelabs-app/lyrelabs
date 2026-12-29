// tests/integration/sessions/live-annotation-tracks.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { modelAnnotations } from '../../../app/src/annotations/document.js';
import {
    eyeCues,
    headDirection,
} from '../../../app/src/recipes/packages/lyrelabs.mediapipe/eye-cues.js';
import {
    faceHeadPose,
    faceMatrixRowMajor,
} from '../../../app/src/recipes/packages/lyrelabs.mediapipe/nodes.js';
import {
    appendLiveAnnotationTracks,
    LIVE_ANNOTATION_SAMPLE_CAP,
    liveAnnotationKey,
    visibleObservation,
} from '../../../app/src/streaming/live-annotation-tracks.js';
import {
    applyEyeParameters,
    eyeRay,
    GNM_MATERIAL_NAMES,
} from '../../../src/recipes/packages/lyrelabs.gnm/appearance.mjs';

const hash = 'a'.repeat(64);
const make = (streamId, streamName) => ({
    geometry: { type: 'point', points: [[0.2, 0.3]] },
    label: streamName,
    streamId,
    streamName,
});
const row = (timeMs, annotations, output = 'face.annotations', sourceId = 'camera.frames') => ({
    processorId: 'flow',
    sourceId,
    output,
    timeMs,
    sourceHash: hash,
    annotations: modelAnnotations({ sourceHash: hash, annotations }, hash, 'test'),
    artifact: { type: 'viewer.annotations', value: { sourceHash: hash, annotations } },
});
test('model streams survive validation, stay distinct within a single output and use the session clock', () => {
    const items = [
        make('face', 'Facial landmarks'),
        make('gaze', 'Gaze direction'),
        make('gaze', 'Gaze direction'),
        make('blink', 'Eye blinks'),
    ];
    const first = row(20, items),
        gaze = liveAnnotationKey(first, first.annotations[1]);
    let tracks = appendLiveAnnotationTracks({}, first, 100);
    assert.equal(Object.keys(tracks).length, 3);
    assert.deepEqual(tracks[gaze].samples, [120]);
    tracks = appendLiveAnnotationTracks(tracks, row(40, [items[0]], 'decode.annotations'), 100);
    assert.equal(Object.keys(tracks).length, 4);
    tracks = appendLiveAnnotationTracks(tracks, row(50, items), 100);
    assert.deepEqual(tracks[gaze].samples, [120, 150]);
    assert.equal(first.annotations[1].streamName, 'Gaze direction');
    assert.throws(() =>
        modelAnnotations(
            { sourceHash: hash, annotations: [{ ...items[0], streamId: '' }] },
            hash,
            'test',
        ),
    );
    const filtered = visibleObservation(first, (id) => id !== gaze);
    assert.equal(filtered.annotations.length, 2);
    assert.equal(filtered.artifact.value.annotations.length, 2);
    assert.equal(first.annotations.length, 4);
    assert.equal(first.artifact.value.annotations.length, 4);
});
test('live sample history is bounded and ignores duplicate or older frames', () => {
    let tracks = {};
    const item = make('body', 'Body pose');
    for (let i = 0; i < LIVE_ANNOTATION_SAMPLE_CAP + 12; i++)
        tracks = appendLiveAnnotationTracks(tracks, row(i, [item]));
    const key = Object.keys(tracks)[0];
    assert.equal(tracks[key].samples.length, LIVE_ANNOTATION_SAMPLE_CAP);
    assert.equal(tracks[key].samples[0], 12);
    assert.strictEqual(appendLiveAnnotationTracks(tracks, row(3, [item])), tracks);
    assert.strictEqual(appendLiveAnnotationTracks(tracks, row(1000, [])), tracks);
});
test('face transform removes scale and emits named YXZ rotation channels', () => {
    const angle = 0.37,
        c = Math.cos(angle) * 2,
        s = Math.sin(angle) * 2;
    const pose = faceHeadPose([c, 0, s, 7, 0, 2, 0, 8, -s, 0, c, 9, 0, 0, 0, 1]);
    assert.ok(Math.abs(pose.y - angle) < 1e-12);
    assert.equal(Math.abs(pose.x), 0);
    assert.equal(pose.z, 0);
    assert.deepEqual(faceHeadPose([1, 2]), {});
});
test('native eye materials follow exporter IDs; open blink targets restore neutral and optical rays use native FK', () => {
    assert.deepEqual(GNM_MATERIAL_NAMES.slice(4), ['sclera', 'iris', 'pupil']);
    const model = {
        meta: { expressionNames: ['left_eye_region_0', 'right_eye_region_0', 'mouth'] },
        setJointRotation() {},
        jointsWorld: new Float32Array([0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6]),
        getJointWorldRotation: () => [0, 0, 1, 0, 1, 0, -1, 0, 0],
    };
    const expression = new Float32Array([0.9, 0.5, 0.4]);
    applyEyeParameters(
        model,
        expression,
        { left: [1, 0, 0], right: [0, 1, 0] },
        { 'eye.left.blink': 0 },
    );
    assert.equal(expression[0], 0);
    assert.equal(expression[1], 0.5);
    assert.deepEqual(eyeRay(model, 2, 2), [
        [1, 2, 3],
        [3, 2, 3],
    ]);
});
test('gaze stream is available even for a centered eye and is absent if gaze is disabled', () => {
    const p = [];
    for (const [i, x, y] of [
        [263, 0.6, 0.4],
        [362, 0.5, 0.4],
        [473, 0.55, 0.4],
        [386, 0.55, 0.38],
        [374, 0.55, 0.42],
    ])
        p[i] = { x, y };
    const yes = eyeCues(p, { eyeBlinkLeft: 0 }, 1, true, false),
        no = eyeCues(p, { eyeBlinkLeft: 0 }, 1, false, false);
    assert.equal(yes.channels['left.ray'], 1);
    assert.ok(
        yes.annotations.some(
            (a) => a.streamId === 'gaze-left' && a.geometry.type === 'eye-direction',
        ),
    );
    assert.equal(no.annotations.length, 0);
});

test('packed Web SDK head rotation is converted before Euler extraction and ray projection', () => {
    const angle = 0.4,
        c = Math.cos(angle),
        s = Math.sin(angle);
    const packed = [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 1, 2, -30, 1];
    const matrix = faceMatrixRowMajor(packed, 4, 4);
    assert.deepEqual(matrix, [c, 0, s, 1, 0, 1, 0, 2, -s, 0, c, -30, 0, 0, 0, 1]);
    assert.ok(Math.abs(faceHeadPose(matrix).y - angle) < 1e-12);
    const points = [];
    points[1] = { x: 0.5, y: 0.5, z: 0 };
    points[33] = { x: 0.4, y: 0.4 };
    points[263] = { x: 0.6, y: 0.4 };
    const [image, spatial] = headDirection(points, 1.5, matrix);
    assert.ok(image.geometry.points[1][0] > image.geometry.points[0][0]);
    assert.ok(spatial.geometry.vertices[1][2] > spatial.geometry.vertices[0][2]);
    assert.deepEqual(faceMatrixRowMajor([1, 2], 4, 4), []);
});
