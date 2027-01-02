// tests/examples/models/mirroring-projects.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { mapParameters, parseMappings } from '../../../app/src/flows/parameter-mapping.js';
import { NodeRegistry } from '../../../app/src/flows/registry.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { eyeCues } from '../../../app/src/recipes/packages/lyrelabs.mediapipe/eye-cues.js';
import {
    configuredViewportOutputs,
    selectConfiguredViewport,
} from '../../../app/src/streaming/configured-viewport.js';
import { observationStreamKey } from '../../../app/src/streaming/preview-observations.js';
import { resolveLiveSlot } from '../../../app/src/streaming/project-assets.js';
import { LivePipeline } from '../../../app/src/streaming/runtime.js';
import { workflowProcessor } from '../../../app/src/streaming/workflow.js';
import { parseExplorerPreferences } from '../../../app/src/viewers/preferences.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';
import { landmarks } from './face-landmarks.mjs';

const left = [0.1, 0.1, 0.3, 0.3],
    right = [0.6, 0.1, 0.8, 0.3];
const points = ([x, y, a, b]) => [
    { x, y },
    { x: a, y: b },
];
test('archived mirroring flow routes independent expressions and eye/head cues to both GNM assets', async () => {
    const base = createNodeRegistry(),
        registry = new NodeRegistry(base.data);
    let faces = [
        [left, 0.2],
        [right, 0.8],
    ];
    for (const definition of base.list()) {
        registry.register(
            definition.id !== 'vision.mediapipe-face'
                ? definition
                : {
                      ...definition,
                      async execute(inputs) {
                          const sourceHash = await hashBlob(inputs.image.value.blob);
                          return {
                              result: {
                                  type: 'json.object',
                                  value: {
                                      sourceHash,
                                      landmarks: faces.map(([box]) => points(box)),
                                      expressions: faces.map(([, smile]) => ({
                                          mouthSmileLeft: smile,
                                      })),
                                      eyeCues: faces.map(([, smile]) => ({
                                          'left.yaw': smile * 0.1,
                                          'left.ray': 1,
                                      })),
                                      headPose: faces.map(() => ({ ray: 1 })),
                                  },
                              },
                              annotations: {
                                  type: 'viewer.annotations',
                                  value: { sourceHash, annotations: [] },
                              },
                          };
                      },
                  },
        );
    }
    const files = await readArchive(
        new Blob([
            await readFile('examples/projects/multi-person-starter/multi-person-starter.zip'),
        ]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const flow = (await readLaboratoryArchive(files, project.id)).workflow.flows[0];
    const signal = new AbortController().signal;
    const runner = await workflowProcessor(flow, registry, ['image', 'binary']).open(signal);
    const packet = (id, name, mime, sequence = 0) => ({
        sourceId: id,
        sequence,
        timeMs: sequence * 40,
        asset: { name, mime, blob: new Blob([name]) },
    });
    const h1 = packet('head-1', 'person-1.gnm.json', 'application/vnd.lyrelabs.gnm+json'),
        h2 = packet('head-2', 'person-2.gnm.json', 'application/vnd.lyrelabs.gnm+json');
    let sequence = 0;
    async function run(a, b) {
        const cam = packet('camera', 'frame.png', 'image/png', sequence++);
        const result = await runner.processSet(
            new Map([
                ['camera', cam],
                ['head-1', h1],
                ['head-2', h2],
            ]),
            signal,
        );
        result.commit?.();
        for (const [id, head, value] of [
            ['state-1.state', h1, a],
            ['state-2.state', h2, b],
        ]) {
            assert.equal(result.targets[id], head);
            const output = result.outputs[id];
            assert.equal(output.value.sourceHash, await hashBlob(head.asset.blob));
            const channels = output.value.annotations[0].geometry.values;
            assert.equal(channels['semantic.happy'], value);
            assert.ok(Math.abs(channels['eye.left.yaw'] - value * 0.1) < 1e-9);
            assert.equal(channels['head.ray'], value ? 1 : 0);
        }
    }
    try {
        await run(0.2, 0.8);
        faces.reverse();
        await run(0.2, 0.8);
        faces = [[left, 0.2]];
        for (let i = 0; i < 6; i++) await run(0.2, 0);
        faces = [
            [left, 0.2],
            [[0.7, 0.7, 0.9, 0.9], 0.9],
        ];
        await run(0.2, 0.9);
    } finally {
        await runner.dispose();
    }
});

test('actual project archive source IDs and selected viewport outputs survive live packet routing', async () => {
    const base = createNodeRegistry(),
        registry = new NodeRegistry(base.data);
    for (const definition of base.list()) {
        registry.register(
            definition.id !== 'vision.mediapipe-face'
                ? definition
                : {
                      ...definition,
                      async execute(inputs) {
                          const sourceHash = await hashBlob(inputs.image.value.blob);
                          return {
                              result: {
                                  type: 'json.object',
                                  value: {
                                      sourceHash,
                                      landmarks: [points(left), points(right)],
                                      expressions: [
                                          { mouthSmileLeft: 0.25 },
                                          { mouthSmileLeft: 0.75 },
                                      ],
                                  },
                              },
                              annotations: {
                                  type: 'viewer.annotations',
                                  value: { sourceHash, annotations: [] },
                              },
                          };
                      },
                  },
        );
    }
    const files = await readArchive(
        new Blob([
            await readFile('examples/projects/multi-person-starter/multi-person-starter.zip'),
        ]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const basePath = `projects/${project.id}/lyrelabs/`;
    const [dataset] = await projectDatasets(files, basePath);
    const preferences = parseExplorerPreferences(
        JSON.parse(await files.get(`${basePath}explorer.json`).text()),
    );
    const { workflow } = await readLaboratoryArchive(files, project.id);
    const flow = workflow.flows[0];
    const id = `workflow:${JSON.stringify([workflow.id, workflow.version, flow.id])}`;
    assert.equal(preferences.liveProcessors[0], id);
    const sources = [
        {
            id: 'camera.frames',
            name: 'Camera frames',
            format: 'image',
            asset: { name: 'frame.jpg', mime: 'image/jpeg', blob: new Blob(['frame']) },
        },
    ];
    for (const record of dataset.records) {
        const asset = record.assets[0];
        const sourceId = `asset.${await hashBlob(new Blob([JSON.stringify([dataset.config.id, record.id, 0, asset.hash])]))}`;
        sources.push({
            id: sourceId,
            name: asset.name,
            format: 'binary',
            asset: { ...asset, blob: projectAsset(files, basePath, asset.hash) },
        });
    }
    const definition = workflowProcessor(flow, registry, ['image', 'binary'], { id });
    const bindings = Object.fromEntries(
        definition.slots.map((slot) => [slot.name, resolveLiveSlot(slot, sources)]),
    );
    const outputs = configuredViewportOutputs(flow, id, registry, sources);
    const rows = new Map(),
        errors = [];
    const pipeline = new LivePipeline(
        [{ definition, bindings, intervalMs: 100 }],
        (row) => {
            rows.set(observationStreamKey(row), row);
        },
        (_id, error) => {
            errors.push(error);
        },
    );
    try {
        await pipeline.initialize();
        for (const source of sources)
            pipeline.offer({ sourceId: source.id, sequence: 0, timeMs: 100, asset: source.asset });
        for (let i = 0; i < 100 && rows.size < 3 && !errors.length; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(errors, []);
        for (const [i, view] of preferences.liveViews.slice(0, 2).entries()) {
            const source = sources[i + 1];
            assert.equal(view.source, source.id);
            const configured = selectConfiguredViewport(
                outputs,
                view.source,
                'gnm.parameters@1',
                view.output,
            );
            assert.ok(configured);
            const row = rows.get(view.output);
            assert.ok(row, `Missing routed live state ${view.output}`);
            assert.equal(row.sourceHash, source.asset.hash);
            assert.equal(
                row.annotations[0].geometry.values['semantic.happy'],
                i === 0 ? 0.25 : 0.75,
            );
        }
    } finally {
        pipeline.stop();
    }
});

test('the face and body project maps both eye channels', async () => {
    const registry = createNodeRegistry();
    const files = await readArchive(
        new Blob([await readFile('examples/projects/face-body-starter/face-body-starter.zip')]),
    );
    const [p] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const flow = (await readLaboratoryArchive(files, p.id)).workflow.flows[0];
    assert.deepEqual(validateGraph(flow, registry).errors, []);
    const node = flow.nodes.find((n) => n.id === 'face');
    assert.equal(node.settings.gaze, true);
    assert.equal(node.settings.blink, true);
    assert.ok(
        flow.outputRoutes.some(
            (r) => r.node === 'face' && r.port === 'annotations' && r.slot === 'camera',
        ),
    );
    const map = flow.nodes.find((n) => n.id === 'face-map');
    const cues = eyeCues(
        landmarks(),
        { eyeBlinkLeft: 0.4, eyeBlinkRight: 0.2 },
        16 / 9,
        true,
        true,
    );
    const state = mapParameters({ eyeCues: [cues.channels] }, parseMappings(map.settings.mappings));
    assert.equal(state['eye.left.blink'], 0.4);
    assert.equal(state['eye.right.blink'], 0.2);
    assert.ok(state['eye.right.yaw'] > 0);
});
