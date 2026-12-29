// tests/integration/viewers/entity-attachment.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    modelAnnotations,
    stagePredictions,
    validateAnnotations,
} from '../../../app/src/annotations/document.js';
import { positionAnnotation, retimeAnnotation } from '../../../app/src/annotations/editing.js';
import {
    attachEntityPoint,
    detachEntityPoint,
    entityGeometry,
} from '../../../app/src/annotations/entity-attachment.js';
import { sceneEntityPositions } from '../../../app/src/domains/simulation/entities.js';
import { runEpisode } from '../../../app/src/domains/simulation/episode.js';
import { EpisodeReplay } from '../../../app/src/domains/simulation/replay.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    composeSourceCollection,
    sourceCollection,
} from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { SampleTabStore, sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import { applyViewportEdit } from '../../../app/src/viewers/viewport-editing.js';
import { validateSelection } from '../../../app/src/viewers/workflow-tools.js';

const hash = '1'.repeat(64);
const original = {
    id: 'point',
    assetHash: hash,
    entity: 'scene:agent-0',
    ordinal: 3,
    label: 'Target',
    geometry: { type: 'point', points: [[0.25, 0.5]] },
};
const anchor = () => [0.125, 0.5];
const signal = () => new AbortController().signal;
const validate = (item) => validateAnnotations({ version: 1, items: [item] });

test('attachment is explicit, bounded, preserves identity and translates only display geometry', () => {
    const attached = attachEntityPoint(original, 3, anchor);
    assert.deepEqual(attached.entityAttachment, { origin: [0.125, 0.5], referenceOrdinal: 3 });
    assert.equal(attached.ordinal, undefined);
    assert.deepEqual(entityGeometry(attached, anchor), original.geometry);
    assert.deepEqual(
        entityGeometry(attached, () => [0.5, 0.75]),
        { type: 'point', points: [[0.625, 0.75]] },
    );
    assert.deepEqual(
        entityGeometry(original, () => [0.5, 0.75]),
        original.geometry,
    );
    assert.equal(entityGeometry(attached), undefined);
    assert.equal(
        entityGeometry(attached, () => [1, 0.5]),
        undefined,
    );
    assert.equal(
        entityGeometry(attached, () => [NaN, 0.5]),
        undefined,
    );
    assert.equal(
        entityGeometry(attached, () => undefined),
        undefined,
    );
    assert.equal(original.ordinal, 3);
    assert.equal(original.entityAttachment, undefined);
    assert.deepEqual(attached.geometry, original.geometry);
    const restored = detachEntityPoint(attached);
    assert.deepEqual(JSON.parse(JSON.stringify(restored)), original);
    assert.deepEqual(JSON.parse(JSON.stringify({ ...attached, ...restored })), original);
    const detached = detachEntityPoint(attached, { ordinal: 8, position: () => [0.5, 0.75] });
    assert.equal(detached.ordinal, 8);
    assert.equal(detached.entityAttachment, undefined);
    assert.deepEqual(detached.geometry.points, [[0.625, 0.75]]);
    assert.throws(
        () => detachEntityPoint(attached, { ordinal: 8, position: () => undefined }),
        /unavailable/,
    );
    assert.throws(() => attachEntityPoint(original, 4, anchor), /recorded step/);
    assert.throws(() => attachEntityPoint(original, 3, () => undefined), /unavailable/);
    assert.ok(validateSelection({ sourceHash: hash, annotation: original }));
    assert.equal(validateSelection({ sourceHash: hash, annotation: attached }), false);
    assert.throws(() => positionAnnotation(attached, 2), /Detach/);
    assert.throws(() => retimeAnnotation(attached, 0, 100), /Detach/);
    for (const invalid of [
        null,
        {},
        { origin: [-1, 0], referenceOrdinal: 3 },
        { origin: [0, 0], referenceOrdinal: Number.MAX_SAFE_INTEGER },
        { origin: [0, 0], referenceOrdinal: 1.5 },
        { origin: [0, 0], referenceOrdinal: 1, other: true },
    ])
        assert.throws(
            () => validate({ ...attached, entityAttachment: invalid }),
            /entity attachment/,
        );
    for (const patch of [
        { entity: '' },
        { entity: undefined },
        { ordinal: 3 },
        { timeMs: 0 },
        { endTimeMs: 100 },
        { page: 1 },
        { geometry: { type: 'note' } },
    ])
        assert.throws(() => validate({ ...attached, ...patch }), /entity attachment/);
});

test('real deterministic episode seeks keep a noncentral point attached in both directions', async () => {
    const scenario = {
        version: 1,
        environment: 'continuous-arena',
        environmentVersion: 1,
        seed: 42,
        maxSteps: 100,
        config: {
            starts: [
                [0.15, 0.25],
                [0.15, 0.75],
            ],
            goals: [
                [0.8, 0.25],
                [0.8, 0.75],
            ],
            obstacles: [[0.5, 0.5, 0.12]],
            radius: 0.05,
            acceleration: 2,
            maxSpeed: 0.5,
            damping: 0.95,
            stepSeconds: 0.05,
        },
    };
    const episode = await runEpisode(
        scenario,
        Array.from({ length: 40 }, () => [1, 0, 1, 0]),
        signal(),
    );
    const replay = new EpisodeReplay(episode);
    const positions = async (step) =>
        sceneEntityPositions((await replay.seek(step, signal())).scene);
    const first = await positions(3),
        id = 'scene:agent-0';
    assert.ok(first.has(id));
    const [x, y] = first.get(id),
        point = { ...original, geometry: { type: 'point', points: [[x + 0.01, y - 0.01]] } };
    const attached = attachEntityPoint(point, 3, (k) => first.get(k));
    for (const step of [0, 10, replay.length, 2, 3]) {
        const frame = await positions(step),
            p = entityGeometry(attached, (k) => frame.get(k)).points[0];
        const center = frame.get(id);
        assert.ok(Math.abs(p[0] - center[0] - 0.01) < 1e-12);
        assert.ok(Math.abs(p[1] - center[1] + 0.01) < 1e-12);
    }
    assert.deepEqual(
        entityGeometry(attached, (k) => first.get(k)),
        point.geometry,
    );
});

test('source-scoped transactions, history and session archives preserve attachment metadata', async () => {
    const sample = (name) => ({ name, mime: 'application/json', blob: new Blob(['same content']) });
    const root = await composeSourceCollection([
        { sample: sample('one.simulation.episode.json') },
        { sample: sample('two.simulation.episode.json') },
    ]);
    const [a, b] = sourceCollection(root).sources;
    const before = { ...original, assetHash: a.ref.hash, sourceInstanceId: a.ref.instanceId };
    const other = { ...before, id: 'other', sourceInstanceId: b.ref.instanceId };
    const next = attachEntityPoint(before, 3, anchor);
    const items = [before, other];
    const edit = { type: 'replace', before, after: next };
    assert.throws(
        () => applyViewportEdit(root, b.sample, b.ref.hash, items, edit),
        /another source/,
    );
    const attached = applyViewportEdit(root, a.sample, a.ref.hash, items, edit);
    assert.deepEqual(attached[0].entityAttachment, next.entityAttachment);
    assert.deepEqual(attached[1], other);
    assert.throws(() => applyViewportEdit(root, a.sample, a.ref.hash, attached, edit), /changed/);
    const tabs = new SampleTabStore(),
        key = sampleTabKey(root);
    tabs.open(key, root, items);
    tabs.commit(key, attached);
    tabs.step(key, 'undo');
    assert.deepEqual(tabs.get(key).items, items);
    tabs.step(key, 'redo');
    assert.deepEqual(tabs.get(key).items, JSON.parse(JSON.stringify(attached)));
    const reopened = await viewerSessionSample(
        await unpackSession(await packSession(await createViewerSession(root, attached))),
    );
    assert.deepEqual(reopened.viewerDraft.items, JSON.parse(JSON.stringify(attached)));
    const restored = applyViewportEdit(root, a.sample, a.ref.hash, attached, {
        type: 'replace',
        before: attached[0],
        after: detachEntityPoint(attached[0]),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(restored)), items);
});

test('explicit model attachment survives source binding without acquiring a new timeline index', () => {
    const attachment = attachEntityPoint(original, 3, anchor);
    const [model] = modelAnnotations({ sourceHash: hash, annotations: [attachment] }, hash, 'test');
    const [staged] = stagePredictions([], [model], hash, { ordinal: 9 });
    assert.deepEqual(staged.entityAttachment, attachment.entityAttachment);
    assert.equal(staged.ordinal, undefined);
    assert.equal(staged.reviewStatus, 'prediction');
});
