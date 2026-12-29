// tests/examples/viewers/parameter-targets.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { parameterTargetSlots } from '../../../app/src/flows/parameter-targets.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import {
    origin,
    poseFields,
    validateRobot,
} from '../../../app/src/recipes/packages/lyrelabs.robot-urdf/model.js';
import { projectAssetParameterFields } from '../../../app/src/streaming/project-assets.js';
import { viewportRegistry } from '../../../app/src/viewers/viewport.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const registry = createNodeRegistry();
const node = (id, type, settings = {}) => ({
    id,
    type,
    version: 1,
    x: 0,
    y: 0,
    settings: { ...registry.get(type, 1).defaults, ...settings },
});
const edge = (from, out, to, input) => ({ id: from + out + to + input, from, out, to, in: input });
test('mapping target discovery follows declared merge ports and the connected asset slot', () => {
    const nodes = [
        node('map', 'control.map-parameters'),
        node('merge', 'control.merge-parameters'),
        node('target', 'robot.urdf-kinematics'),
        node('bound', 'input.bound-asset', { slot: 'robot', 'asset-name': 'custom.urdf' }),
        node('unrelated', 'input.bound-asset', { slot: 'other', 'asset-name': 'other.urdf' }),
    ];
    const edges = [
        edge('map', 'parameters', 'merge', 'a'),
        edge('merge', 'parameters', 'target', 'coordinates'),
        edge('bound', 'asset', 'target', 'asset'),
    ];
    const flow = { nodes, edges };
    assert.deepEqual(parameterTargetSlots(flow, registry, 'map'), [
        { slot: 'robot', preferredName: 'custom.urdf' },
    ]);
    assert.deepEqual(
        parameterTargetSlots({ ...flow, edges: edges.slice(0, 2) }, registry, 'map'),
        [],
    );
    assert.deepEqual(
        parameterTargetSlots(
            {
                ...flow,
                edges: [...edges.slice(0, 2), edge('unrelated', 'asset', 'target', 'asset')],
            },
            registry,
            'map',
        ),
        [{ slot: 'other', preferredName: 'other.urdf' }],
    );
});
test('registered URDF field metadata includes physical limits and excludes fixed and mimic joints', () => {
    const robot = validateRobot({
        name: 'custom',
        root: '',
        links: ['base', 'a', 'b', 'c', 'd'].map((name) => ({ name, visuals: [] })),
        joints: [
            {
                name: 'turn',
                parent: 'base',
                child: 'a',
                type: 'revolute',
                origin: origin(),
                axis: [0, 0, 1],
                lower: -1,
                upper: 2,
            },
            {
                name: 'slide',
                parent: 'a',
                child: 'b',
                type: 'prismatic',
                origin: origin(),
                axis: [1, 0, 0],
                lower: 0,
                upper: 0.2,
            },
            {
                name: 'fixed',
                parent: 'b',
                child: 'c',
                type: 'fixed',
                origin: origin(),
                axis: [1, 0, 0],
            },
            {
                name: 'follower',
                parent: 'c',
                child: 'd',
                type: 'revolute',
                origin: origin(),
                axis: [0, 0, 1],
                lower: -1,
                upper: 2,
                mimic: { joint: 'turn', multiplier: 1, offset: 0 },
            },
        ],
    });
    const fields = poseFields(robot);
    assert.deepEqual(
        fields.find((f) => f.key === 'joint:turn'),
        { key: 'joint:turn', name: 'turn', unit: 'rad', initial: 0, lower: -1, upper: 2 },
    );
    assert.equal(fields.find((f) => f.key === 'joint:slide').unit, 'm');
    assert(!fields.some((f) => ['joint:fixed', 'joint:follower'].includes(f.key)));
    assert.equal(
        typeof viewportRegistry.get({ id: 'robot.urdf', version: 1 }).parameterFields,
        'function',
    );
});
test('template graphs discover their actual target resource names and MHR limits', async () => {
    const signal = new AbortController().signal;
    for (const name of ['face-body-starter', 'athlete-starter']) {
        const files = await readArchive(
            new Blob([await readFile(`examples/projects/${name}/${name}.zip`)]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text()).map(
            parseArchiveProject,
        );
        const lab = await readLaboratoryArchive(files, project.id);
        const flow = lab.workflow.flows[0];
        const targets = flow.nodes
            .filter((n) => n.type === 'control.map-parameters')
            .flatMap((n) => parameterTargetSlots(flow, registry, n.id));
        const names = targets.map((t) => t.preferredName);
        if (name === 'athlete-starter') {
            assert(names.includes('T12.urdf'));
            assert(names.includes('Allegro-right.urdf'));
            continue;
        }
        assert(names.includes('head.gnm.json'));
        assert(names.includes('body.mhr.json'));
        const base = `projects/${project.id}/lyrelabs/`;
        const datasets = await projectDatasets(files, base);
        const records = datasets.flatMap((d) => d.records);
        const resource = async (filename) => {
            const record = records.find((r) => r.assets.some((a) => a.name === filename));
            const assets = record.assets.map((a) => ({
                ...a,
                blob: projectAsset(files, base, a.hash),
            }));
            const asset = assets.find((a) => a.name === filename);
            return {
                id: filename,
                asset: { ...asset, attachments: assets.filter((a) => a !== asset) },
            };
        };
        const fields = await projectAssetParameterFields(await resource('body.mhr.json'), signal);
        assert.equal(fields.length, 204);
        assert.equal(fields[0].key, 'pose.0');
        assert(Number.isFinite(fields[0].lower));
        const face = await projectAssetParameterFields(await resource('head.gnm.json'), signal);
        assert(face.some((f) => f.key === 'eye.left.blink' && f.upper === 1));
    }
});
