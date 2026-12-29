// tests/examples/workspace/research-examples.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { builtinWorkflow, parseRecipe } from '../../../app/src/recipes/catalogue.js';
import { associatePeople } from '../../../app/src/recipes/packages/lyrelabs.person-tracking/tracking.js';
import { parseExplorerPreferences } from '../../../app/src/viewers/preferences.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const left = [0.1, 0.1, 0.3, 0.3],
    right = [0.6, 0.1, 0.8, 0.3];
test('spatial tracking persists across detection reordering and short gaps', () => {
    const first = associatePeople([left, right], { nextId: 1, tracks: [] }, 0.2, 2);
    assert.deepEqual(
        first.current.map((p) => p.id),
        [1, 2],
    );
    const reversed = associatePeople([right, left], first.state, 0.2, 2);
    assert.deepEqual(
        reversed.current.map((p) => p.id),
        [2, 1],
    );
    const gap = associatePeople([left], reversed.state, 0.2, 2);
    assert.deepEqual(
        associatePeople([right, left], gap.state, 0.2, 2).current.map((p) => p.id),
        [2, 1],
    );
    const expired = associatePeople([], gap.state, 0.2, 0);
    assert.equal(associatePeople([right], expired.state, 0.2, 0).current[0].id, 3);
});

test('tracked selection preserves per-person channels and does not substitute absent IDs', async () => {
    const registry = createNodeRegistry(),
        track = registry.get('vision.track-people', 1),
        select = registry.get('vision.select-person', 1);
    const sourceHash = 'a'.repeat(64);
    const points = (box) => [
        { x: box[0], y: box[1] },
        { x: box[2], y: box[3] },
    ];
    const result = track.execute(
        {
            result: {
                type: 'json.object',
                value: {
                    sourceHash,
                    landmarks: [points(left), points(right)],
                    expressions: [{ smile: 0.1 }, { smile: 0.9 }],
                },
            },
            source: { type: 'viewer.annotations', value: { sourceHash, annotations: [] } },
        },
        track.defaults,
        new AbortController().signal,
        { inputs: {} },
    );
    for (const artifact of Object.values(result)) registry.data.validate(artifact, artifact.type);
    const second = select.execute({ people: result.people }, { 'track-id': 2 });
    assert.deepEqual(second.result.value.expressions, [{ smile: 0.9 }]);
    const missing = select.execute({ people: result.people }, { 'track-id': 4 });
    assert.equal(missing.present.value, 0);
    assert.deepEqual(missing.result.value.expressions, []);
});

test('research collections and new example archives parse with installed registries', async () => {
    const registry = createNodeRegistry();
    for (const id of [
        'multi-person-pose-collection',
        'multi-person-face-collection',
        'environmental-monitoring-method',
        'sequence-quality-method',
    ])
        assert.ok(parseRecipe(JSON.stringify(builtinWorkflow(id)), registry).flows.length);
    for (const id of ['multi-person-starter', 'environmental-starter', 'dna-starter']) {
        const files = await readArchive(
            new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text()).map(
            parseArchiveProject,
        );
        const lab = await readLaboratoryArchive(files, project.id);
        assert.equal(lab.workflow.id, id);
        const base = `projects/${project.id}/lyrelabs/`;
        const datasets = await projectDatasets(files, base);
        for (const dataset of datasets)
            for (const record of dataset.records)
                for (const asset of record.assets) {
                    const blob = projectAsset(files, base, asset.hash);
                    assert.equal(blob.size, asset.size);
                    assert.equal(await hashBlob(blob), asset.hash);
                    if (
                        id !== 'multi-person-starter' &&
                        !asset.name.endsWith('.field-slice.json')
                    ) {
                        const flow =
                            id === 'environmental-starter' && asset.name === 'elnino.csv'
                                ? lab.workflow.flows[1]
                                : lab.workflow.flows[0];
                        const run = await executeFlow(
                            flow,
                            registry,
                            new AbortController().signal,
                            {
                                inputs: { sample: { type: 'asset', value: { ...asset, blob } } },
                            },
                        );
                        assert.equal(run.outputs.size, flow.nodes.length);
                    }
                }
        if (id === 'multi-person-starter') {
            const prefs = parseExplorerPreferences(
                JSON.parse(await files.get(`${base}explorer.json`).text()),
            );
            assert.equal(prefs.liveViews.length, 3);
            assert.equal(prefs.liveProcessors.length, 1);
            assert.equal(
                lab.workflow.flows.filter((f) => !f.nodes.some((n) => n.type === 'ui.button'))
                    .length,
                2,
            );
            assert.equal(lab.workflow.flows[0].feedbackRoutes[0].port, 'state');
            assert.notEqual(
                datasets[0].records[0].assets[0].hash,
                datasets[0].records[1].assets[0].hash,
            );
        }
    }
});
