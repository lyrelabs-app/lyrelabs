// tests/integration/viewers/editable-spatial-modules.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    forwardKinematics,
    normalizePose,
    origin,
    POSE_SCHEMA,
    parseMesh,
    poseAt,
    robotScene,
    validateRobot,
} from '../../../app/src/recipes/packages/lyrelabs.robot-urdf/model.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    composeSourceCollection,
    sourceAttachments,
    sourceCollection,
} from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import { SampleTabStore, sampleTabKey } from '../../../app/src/viewers/sample-tabs.js';
import { parseCloud } from '../../../app/src/viewers/spatial-cloud.js';
import { companionViewportState, viewportRegistry } from '../../../app/src/viewers/viewport.js';
import { applyViewportEdit } from '../../../app/src/viewers/viewport-editing.js';

const bytes = (text) => new TextEncoder().encode(text);
const file = (name, text) => ({ name, mime: 'application/octet-stream', blob: new Blob([text]) });
const ply = (format) =>
    `ply\nformat ${format} 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nend_header\n`;
const points = [
    [1, 2, 3],
    [-4, 5, 6],
];
test('point cloud ASCII, endian PLY, PCD and XYZ use explicit source units', () => {
    assert.deepEqual(parseCloud('a.ply', bytes(`${ply('ascii')}1 2 3\n-4 5 6\n`)).points, points);
    for (const little of [true, false]) {
        const head = bytes(ply(little ? 'binary_little_endian' : 'binary_big_endian'));
        const data = new Uint8Array(head.length + 24);
        data.set(head);
        const view = new DataView(data.buffer);
        points.flat().forEach((v, i) => {
            view.setFloat32(head.length + i * 4, v, little);
        });
        assert.deepEqual(parseCloud('a.ply', data).points, points);
        assert.throws(() => parseCloud('a.ply', data.subarray(0, -1)), /Truncated/);
    }
    assert.deepEqual(
        parseCloud('a.pcd', bytes('FIELDS x y z\nPOINTS 2\nDATA ascii\n1 2 3\n-4 5 6\n')).points,
        points,
    );
    assert.equal(parseCloud('a.xyz', bytes('1 2 3\n')).units, 'source-units');
    assert.throws(() => parseCloud('a.xyz', bytes('1 NaN 3')), /coordinate/);
    assert.throws(
        () =>
            parseCloud(
                'a.ply',
                bytes(`${ply('ascii').replace('float x', 'constructor x')}1 2 3\n-4 5 6`),
            ),
        /property/,
    );
});
const robot = () =>
    validateRobot({
        name: 'arm',
        root: '',
        links: ['base', 'arm', 'tool'].map((name) => ({ name, visuals: [] })),
        joints: [
            {
                name: 'shoulder',
                parent: 'base',
                child: 'arm',
                type: 'revolute',
                origin: origin(),
                axis: [0, 0, 1],
                lower: -2,
                upper: 2,
            },
            {
                name: 'extension',
                parent: 'arm',
                child: 'tool',
                type: 'prismatic',
                origin: origin([1, 0, 0]),
                axis: [1, 0, 0],
                lower: 0,
                upper: 1,
            },
        ],
    });
test('URDF forward kinematics, limits, invalid hierarchy, and local mesh geometry', () => {
    const r = robot(),
        pose = { 'joint:shoulder': Math.PI / 2, 'joint:extension': 0.5 };
    const t = forwardKinematics(r, pose).get('tool');
    assert(Math.abs(t.xyz[0]) < 1e-10);
    assert(Math.abs(t.xyz[1] - 1.5) < 1e-10);
    assert.throws(() => normalizePose(r, { 'joint:shoulder': 3 }), /limits/);
    assert.throws(() => normalizePose(r, { unknown: 0 }), /Unknown/);
    const clamped = normalizePose(r, { 'joint:shoulder': 3, 'joint:extension': -1 }, 'clamp');
    assert.equal(clamped['joint:shoulder'], 2);
    assert.equal(clamped['joint:extension'], 0);
    assert.throws(() => normalizePose(r, { unknown: 0 }, 'clamp'), /Unknown/);
    assert.throws(() => normalizePose(r, { 'joint:shoulder': NaN }, 'clamp'), /limits/);
    assert.throws(
        () =>
            validateRobot({
                ...r,
                joints: [
                    ...r.joints,
                    { ...r.joints[0], name: 'bad', parent: 'tool', child: 'base' },
                ],
            }),
        /root/,
    );
    assert(robotScene(r, pose, new Map()).length > 0);
    assert.equal(parseMesh('a.obj', bytes('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3')).length, 3);
});
test('recipe renderers load dynamically, independently of host domain dispatch', async () => {
    for (const [id, name] of [
        ['robot.urdf', 'test.urdf'],
        ['spatial.points', 'test.ply'],
    ]) {
        const d = viewportRegistry.get({ id, version: 1 });
        assert(d.supports(file(name, '')));
        assert(d.autoForSource && d.editsAnnotations);
        assert.equal(typeof (await d.load()).mount, 'function');
    }
});
test('simultaneous source edits share history, preserve pose and cuboid ownership in archives', async () => {
    const root = await composeSourceCollection([
        { sample: file('r.urdf', 'robot') },
        { sample: file('cloud.xyz', '0 0 0') },
    ]);
    const [r, c] = sourceCollection(root).sources;
    const tabs = new SampleTabStore(),
        key = sampleTabKey(root);
    tabs.open(key, root, []);
    const entry = tabs.get(key);
    const commit = (s, edit) =>
        tabs.commit(key, applyViewportEdit(entry.sample, s.sample, s.ref.hash, entry.items, edit));
    commit(r, {
        type: 'add',
        draft: {
            geometry: { type: 'state', schema: POSE_SCHEMA, values: { 'joint:shoulder': 0.1 } },
            label: 'Pose',
            timeMs: 100,
        },
    });
    commit(c, {
        type: 'add',
        draft: {
            geometry: {
                type: 'box3d',
                center: [0, 0, 0],
                size: [1, 1, 1],
                rotation: [0, 0, 0],
                frame: 'pointcloud-local',
                units: 'source-units',
            },
            label: 'Cloud',
            timeMs: 200,
        },
    });
    assert.deepEqual(
        entry.items.map((a) => a.sourceInstanceId),
        [r.ref.instanceId, c.ref.instanceId],
    );
    assert.throws(
        () =>
            applyViewportEdit(root, c.sample, c.ref.hash, entry.items, {
                type: 'remove',
                before: entry.items[0],
            }),
        /another source/,
    );
    const before = entry.items[0];
    commit(r, { type: 'replace', before, after: { ...before, label: 'Updated' } });
    assert.throws(
        () =>
            applyViewportEdit(root, r.sample, r.ref.hash, entry.items, { type: 'remove', before }),
        /changed/,
    );
    tabs.step(key, 'undo');
    tabs.step(key, 'undo');
    assert.equal(entry.items.length, 1);
    tabs.step(key, 'redo');
    tabs.step(key, 'redo');
    assert.equal(entry.items.length, 2);
    const reopened = await viewerSessionSample(
        await unpackSession(await packSession(await createViewerSession(root, entry.items))),
    );
    assert.deepEqual(reopened.viewerDraft.items, entry.items);
    assert.equal(poseAt(entry.items, 150)?.id, entry.items[0].id);
    const state = companionViewportState(
        root,
        c.sample,
        {
            annotations: [],
            positionMs: 100,
            ordinal: 3,
            sourceVisible: true,
            annotationsVisible: true,
        },
        entry.items,
        { positionMs: 200 },
    );
    assert.equal(state.ordinal, undefined);
    assert.equal(state.annotations[0].id, entry.items[1].id);
});
test('attach local mesh to standalone source with undo and portable archive', async () => {
    const r = file('r.urdf', 'robot'),
        mesh = file('tool.obj', 'mesh'),
        tabs = new SampleTabStore(),
        key = sampleTabKey(r);
    tabs.open(key, r, []);
    await tabs.edit(key, { type: 'attach', id: r.name, files: [mesh] });
    const entry = tabs.get(key);
    assert.equal(sourceAttachments(entry.sample)[0].blob, mesh.blob);
    const reopened = await viewerSessionSample(
        await unpackSession(
            await packSession(await createViewerSession(entry.sample, entry.items)),
        ),
    );
    assert.equal(await sourceAttachments(reopened)[0].blob.text(), 'mesh');
    tabs.step(key, 'undo');
    assert.equal(entry.sample, r);
    tabs.step(key, 'redo');
    assert.equal(sourceAttachments(entry.sample).length, 1);
});

test('registered point-cloud Flow node uses the same parser to compute bounds and centroid', async () => {
    const { createNodeRegistry } = await import('../../../app/src/flows/catalogue.js');
    const { executeFlow } = await import('../../../app/src/flows/execution.js');
    const registry = createNodeRegistry();
    const sample = file('sample.xyz', '1 2 3\n-4 5 6');
    const graph = {
        schemaVersion: 1,
        id: 'cloud',
        name: 'Cloud summary',
        nodes: [
            { id: 'input', type: 'input.sample', version: 1, x: 0, y: 0, settings: {} },
            { id: 'bounds', type: 'spatial.cloud-summary', version: 1, x: 0, y: 0, settings: {} },
        ],
        edges: [{ id: 'e', from: 'input', out: 'asset', to: 'bounds', in: 'asset' }],
    };
    const run = await executeFlow(graph, registry, undefined, {
        inputs: { sample: { type: 'asset', value: sample } },
    });
    assert.deepEqual(run.outputs.get('bounds').summary.value, {
        frame: 'pointcloud-local',
        units: 'source-units',
        count: 2,
        min: [-4, 2, 3],
        max: [1, 5, 6],
        centroid: [-1.5, 3.5, 4.5],
    });
});
