// tests/examples/flows/flow-environment-authoring.test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { sceneMediaPath } from '../../../app/src/domains/simulation/media.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { node, parseSingleFlowSource, singleFlowSource } from '../../../app/src/flows/code.js';
import { flowSourceDraft } from '../../../app/src/flows/source-draft.js';
import {
    connectedTemporalFlow,
    connectedTemporalProgram,
} from '../../../app/src/flows/temporal-graph.js';
import {
    parseWorkspaceControls,
    workspaceControlsFor,
} from '../../../app/src/flows/workspace-controls.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { projectTree } from '../../../app/src/projects/project-files.js';
import { readEnvironmentProject } from '../../../app/src/recipes/packages/lyrelabs.environment-composition/authoring.js';
import { designAsset } from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';
import { temporalPreviewAsset } from '../../../app/src/recipes/packages/lyrelabs.simulation/temporal-preview-contract.js';
import { parseExplorerPreferences } from '../../../app/src/viewers/preferences.js';

const program = {
    version: 1,
    root: {
        id: 'loop',
        kind: 'repeat',
        count: 2,
        body: {
            id: 'steps',
            kind: 'sequence',
            children: [
                { id: 'first', kind: 'wait', clock: 'run-ms', duration: 10 },
                { id: 'second', kind: 'wait', clock: 'run-ms', duration: 20 },
            ],
        },
    },
};
const flow = {
    schemaVersion: 1,
    id: 'protocol',
    name: 'Protocol',
    group: 'environment',
    nodes: [
        {
            id: 'routine',
            type: 'flow.routine',
            version: 1,
            x: 0,
            y: 0,
            settings: { program: JSON.stringify(program) },
        },
    ],
    edges: [],
};
test('same Flow JSON and TypeScript source roundtrip, immutable IDE draft, sequence and loop projection', async () => {
    const registry = createNodeRegistry();
    for (const mode of ['json', 'typescript']) {
        const source = singleFlowSource(flow, mode);
        assert.match(source, /"program":\s*\{/);
        const restored = parseSingleFlowSource(source, mode, registry, flow.id);
        assert.deepEqual(JSON.parse(restored.nodes[0].settings.program), program);
        assert.throws(() => parseSingleFlowSource(source, mode, registry, 'different'));
        const ref = await flowSourceDraft(source, mode);
        assert.equal((await flowSourceDraft(source, mode)).revision, ref.revision);
        assert.equal(await projectTree(ref.snapshot).files.get(ref.path).text(), source);
    }
    assert.equal(
        node({ ...flow.nodes[0], settings: { program } }).settings.program,
        JSON.stringify(program),
    );
    const graph = connectedTemporalFlow({ ...flow, nodes: [], edges: [] }, program);
    assert(graph.edges.some((e) => e.from === 'first' && e.to === 'steps' && e.in === 'child-1'));
    assert(graph.edges.some((e) => e.from === 'steps' && e.to === 'loop' && e.in === 'body'));
    assert.deepEqual(connectedTemporalProgram(graph).program, { ...program, seed: 0 });
});
test('gallery protocol startup resolves the real saved Flow and exact scene resources', async () => {
    const registry = createNodeRegistry();
    for (const id of ['psychopy-stroop-data-starter', 'web-component-response-starter']) {
        const files = await readArchive(
            new Blob([
                await readFile(
                    new URL(`../../../examples/projects/${id}/${id}.zip`, import.meta.url),
                ),
            ]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text());
        const root = `projects/${project.id}/lyrelabs/`;
        const { startupProtocol: prefs } = parseExplorerPreferences(
            JSON.parse(await files.get(`${root}explorer.json`).text()),
        );
        assert(prefs);
        const lab = JSON.parse(await files.get(`${root}laboratory.json`).text());
        const flow = lab.workflow.flows.find((f) => f.id === prefs.flow);
        assert(flow);
        const histories = await readProjectFileArchive(files, `${root}file-projects/`);
        const source = histories.find((h) => h.head.id === prefs.design);
        assert(source);
        const scene = await readEnvironmentProject(
            source.snapshots.find((s) => s.revision === source.head.revision),
        );
        assert(scene);
        const controls = workspaceControlsFor(flow.id, lab.workflow.flows);
        assert.equal(parseWorkspaceControls(controls, flow.id, registry).length, 6);
        const preview = await temporalPreviewAsset(
            designAsset(scene.design, scene.seed, scene.maxSteps),
            flow,
            registry,
            async (ref) => {
                const h = histories.find((h) => h.head.id === `stimulus-${ref.revision}`);
                return projectTree(h.snapshots.find((s) => s.revision === ref.revision)).files.get(
                    sceneMediaPath(ref),
                );
            },
            controls,
        );
        assert(preview.name.endsWith('.protocol.simulation.json'));
        if (id.startsWith('web')) assert.equal(preview.attachments.length, 3);
    }
    assert.equal(
        parseExplorerPreferences({ startupProtocol: { design: '', flow: 'x' } }).startupProtocol,
        undefined,
    );
});
