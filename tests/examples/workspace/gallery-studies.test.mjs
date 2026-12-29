// tests/examples/workspace/gallery-studies.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { isGridField } from '../../../app/src/domains/fields/grid.js';
import { isGraphFigure } from '../../../app/src/domains/graphs/figure.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { validateGraph } from '../../../app/src/flows/graph.js';
import { eligibleSourceFlow } from '../../../app/src/flows/source-run.js';
import { initialWebInputs, routeWebAction } from '../../../app/src/flows/web-interface.js';
import { resolveWebInterface } from '../../../app/src/flows/web-interface-source.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { parseRecipe } from '../../../app/src/recipes/catalogue.js';
import { unpackSession } from '../../../app/src/session/archive.js';
import { editableSourceRef } from '../../../app/src/session/source-collection.js';
import { viewerSessionSample } from '../../../app/src/session/viewer-session.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const registry = createNodeRegistry();
const catalogue = JSON.parse(await readFile('examples/projects/index.json', 'utf8')).templates;
async function load(id) {
    const entry = catalogue.find((e) => e.id === id);
    const files = await readArchive(
        new Blob([await readFile(`examples/projects/${entry.downloadUrl}`)]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const base = `projects/${project.id}/lyrelabs/`;
    assert.equal(entry.startPage, 'explore');
    assert.equal(project.startPage, entry.startPage);
    assert.equal(
        JSON.parse(await files.get(`projects/${project.id}/metadata.json`).text()).startPage,
        'explore',
    );
    const lab = await readLaboratoryArchive(files, project.id);
    const { flows } = parseRecipe(JSON.stringify(lab.workflow), registry);
    for (const flow of flows) assert.deepEqual(validateGraph(flow, registry).errors, []);
    const [data] = await projectDatasets(files, base);
    return {
        files,
        base,
        flows,
        data,
        asset: (a) => ({ ...a, blob: projectAsset(files, base, a.hash) }),
    };
}

async function taskModule(p, flowId) {
    const flow = p.flows.find((f) => f.id === flowId);
    const call = flow.nodes.find((n) => n.type === 'flow.task').call;
    const histories = JSON.parse(
        await p.files.get(`${p.base}file-projects/index.json`).text(),
    ).projects;
    const snapshot = histories
        .find((item) => item.id === call.project)
        .snapshots.find((s) => s.revision === call.revision);
    const manifest = snapshot.manifest.files.find((f) => f.path === '.lyrelabs/tasks.json');
    const tasks = JSON.parse(
        await p.files.get(`${p.base}file-projects/objects/${manifest.hash}`).text(),
    ).tasks;
    const task = tasks.find((t) => t.id === call.entry);
    assert.deepEqual(call.contract, {
        inputs: task.inputs,
        outputs: task.outputs,
        settings: task.settings,
    });
    const code = snapshot.manifest.files.find((f) => f.path === task.entrypoint);
    const source = await p.files.get(`${p.base}file-projects/objects/${code.hash}`).text();
    return {
        flow,
        task,
        module: await import(
            `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
        ),
    };
}

test('primary learning examples open Explore and provider training consumes selected scenario', async () => {
    for (const id of [
        'grid-learning-starter',
        'continuous-learning-starter',
        'mujoco-neural-cartpole',
        'mujoco-slider-crank',
        'mujoco-humanoid',
        'mujoco-shadow-hand',
    ]) {
        const p = await load(id);
        if (id === 'mujoco-neural-cartpole') {
            assert.ok(
                p.flows.some(
                    (f) =>
                        f.group === 'training' &&
                        f.nodes.some((n) => n.type === 'training.checkpoint'),
                ),
            );
        } else if (id.startsWith('mujoco-')) {
            const train = p.flows.find((f) => f.id === 'train-policy');
            assert.ok(eligibleSourceFlow(train, registry), id);
            assert.ok(train.nodes.some((n) => n.type === 'simulation.read'));
            assert.ok(p.flows.some((f) => f.id === 'resume-policy'));
        }
    }
    assert.equal(catalogue.find((e) => e.id === 'composed-maze-starter').startPage, 'environments');
});

test('wine study reproduces all four saved figures from measured observations', async () => {
    const p = await load('wine-chemical-fingerprints');
    const { flow, module } = await taskModule(p, 'pca');
    const source = p.asset(p.data.records.find((r) => r.id === 'measurements').assets[0]);
    assert.ok(eligibleSourceFlow(flow, registry));
    const outputs = await module.run({ inputs: { source: { value: source } } });
    assert.deepEqual(outputs.summary.value.cultivarCounts, [59, 71, 48]);
    assert.ok(Math.abs(outputs.summary.value.firstThreeVariancePercent - 66.53) < 0.1);
    assert.ok(
        Math.abs(outputs.summary.value.explainedVariancePercent.reduce((a, b) => a + b, 0) - 100) <
            1e-8,
    );
    assert.equal(outputs.scores.value.traces[0].kind, 'scatter3d');
    for (const id of ['scores', 'chemistry', 'scree', 'correlations']) {
        const saved = JSON.parse(
            await p.asset(p.data.records.find((r) => r.id === id).assets[0]).blob.text(),
        );
        assert.ok(isGraphFigure(saved), id);
        assert.deepEqual(outputs[id].value, saved);
    }
    const histories = await readProjectFileArchive(p.files, `${p.base}file-projects/`);
    const { flow: live, module: liveModule } = await taskModule(p, 'interactive-pca');
    const ui = await resolveWebInterface(live, registry, async (id, revision) =>
        histories.find((h) => h.head.id === id)?.snapshots.find((s) => s.revision === revision),
    );
    assert.ok(ui.sources.html.includes('data-ui-auto-submit'));
    assert.deepEqual(ui.bindings.views.figure, outputs.scores.value);
    const input = initialWebInputs(live, ui.bindings, registry.data);
    const route = routeWebAction(
        live,
        ui.bindings,
        input,
        {
            name: 'analyse',
            key: '',
            value: JSON.stringify({
                components: 7,
                view: 'reconstruction',
                cultivar: '1',
                scale: 'standardized',
                projection: '2d',
            }),
        },
        registry.data,
    );
    assert.equal(route.run, true);
    const filtered = await liveModule.run({
        inputs: { source: { value: source }, ...route.inputs },
    });
    assert.equal(filtered.summary.value.visibleObservations, 71);
    assert.equal(filtered.summary.value.components, 7);
    assert.ok(
        filtered.summary.value.retainedVariancePercent >
            outputs.summary.value.firstThreeVariancePercent,
    );
    assert.ok(
        filtered.summary.value.meanReconstructionError <
            outputs.summary.value.meanReconstructionError,
    );
    assert.equal(filtered.figure.value.traces.length, 1);
    assert.ok(isGraphFigure(filtered.figure.value));
    assert.match(filtered.figure.value.title, /Reconstruction error/);
    const complete = await liveModule.run({
        inputs: {
            source: { value: source },
            controls: { value: { components: 13, view: 'reconstruction' } },
        },
    });
    assert.ok(complete.summary.value.meanReconstructionError < 1e-10);
    const table = await executeFlow(
        p.flows.find((f) => f.id === 'table-scatter'),
        registry,
        undefined,
        { inputs: { sample: { type: 'asset', value: source } } },
    );
    assert.equal(table.outputs.get('scatter').figure.value.traces[0].x.length, 178);
});

test('photographic inspection contains original licensed images, derived views and valid media-edit settings', async () => {
    const p = await load('photographic-inspection-starter');
    const flow = p.flows.find((f) => f.id === 'preprocess');
    assert.ok(eligibleSourceFlow(flow, registry));
    assert.equal(flow.nodes.filter((n) => n.type === 'media.image-edit').length, 2);
    assert.ok(flow.nodes.some((n) => n.type === 'media.image-histogram'));
    assert.ok(flow.edges.some((e) => e.to === 'histogram' && e.in === 'comparison'));
    const prefs = JSON.parse(await p.files.get(`${p.base}explorer.json`).text());
    assert.equal(prefs.openImportedSessions, true);
    const sessions = [...p.files].filter(
        ([key]) => key.startsWith(`${p.base}sessions/`) && key.endsWith('.lyrelabs'),
    );
    assert.equal(sessions.length, 6);
    const originals = new Set(p.data.records.map((r) => r.assets[0].hash));
    for (const [, blob] of sessions) {
        const session = await unpackSession(blob);
        assert.ok(
            originals.has(session.viewer.assetHash),
            'session must retain unmodified source bytes',
        );
        const sample = await viewerSessionSample(session);
        const appearance = editableSourceRef(sample).appearance;
        assert.ok(appearance.effects.stack.length >= 3);
        assert.ok(appearance.effects.left > 0 && appearance.effects.right < 1);
        assert.ok(appearance.effects.stack.every((effect) => effect.enabled));
    }
    for (const r of p.data.records) {
        assert.equal(r.assets.length, 4);
        const original = p.asset(r.assets[0]);
        const bytes = Buffer.from(await original.blob.arrayBuffer());
        assert.equal(bytes[0], 255);
        assert.equal(bytes[1], 216);
        const figure = JSON.parse(await p.asset(r.assets[3]).blob.text());
        assert.ok(isGraphFigure(figure));
        for (const trace of figure.traces)
            assert.ok(Math.abs(trace.y.reduce((a, b) => a + b, 0) - 100) < 1e-8);
    }
});

test('optical fields are valid and each analytic scenario reproduces its plots and central maximum', async () => {
    const p = await load('optical-diffraction-starter');
    const { task, module } = await taskModule(p, 'predict-diffraction');
    const defaults = Object.fromEntries(task.settings.map((s) => [s.id, s.default]));
    for (const r of p.data.records) {
        const outputs = module.run({
            settings: { ...defaults, slits: r.fields.slits, wavelength: r.fields.wavelengthNm },
        });
        const fieldAsset = r.assets.find((a) => a.name.endsWith('.field-slice.json'));
        const field = JSON.parse(await p.asset(fieldAsset).blob.text());
        assert.ok(isGridField(field));
        assert.deepEqual(field, outputs.field.value);
        assert.equal(
            field.values[
                (field.dimensions[1] >> 1) * field.dimensions[0] + (field.dimensions[0] >> 1)
            ],
            1,
        );
        assert.ok(field.values.every((x) => x >= 0 && x <= 1));
        assert.ok(r.assets[0].name.endsWith('-screen.plotly.json'));
        for (const id of ['screen', 'surface', 'profile', 'log-profile']) {
            const saved = JSON.parse(
                await p
                    .asset(r.assets.find((a) => a.name.endsWith(`-${id}.plotly.json`)))
                    .blob.text(),
            );
            assert.ok(isGraphFigure(saved), id);
            assert.deepEqual(outputs[id].value, saved);
        }
        const screen = outputs.screen.value.traces[0];
        assert.equal(screen.kind, 'heatmap');
        assert.ok(screen.z.flat().some((v) => v === -40));
        assert.ok(screen.z.flat().some((v) => v > -20 && v < -5));
        const run = await executeFlow(
            p.flows.find((f) => f.id === 'inspect-field'),
            registry,
            undefined,
            { inputs: { sample: { type: 'asset', value: p.asset(fieldAsset) } } },
        );
        assert.ok(isGraphFigure(run.outputs.get('contour').figure.value));
        assert.ok(isGraphFigure(run.outputs.get('surface').figure.value));
        if (r.fields.slits > 1)
            assert.ok(
                Math.abs(
                    outputs.report.value.fringeSpacingMm -
                        r.fields.wavelengthNm / defaults.separation,
                ) < 1e-12,
            );
    }
    assert.throws(() => module.run({ settings: { ...defaults, separation: 20 } }), /separation/);
});
