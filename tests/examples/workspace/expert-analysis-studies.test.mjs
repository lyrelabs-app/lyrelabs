// tests/examples/workspace/expert-analysis-studies.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { readGridField } from '../../../app/src/domains/fields/grid.js';
import { isGraphFigure } from '../../../app/src/domains/graphs/figure.js';
import { residueContacts } from '../../../app/src/domains/molecules/contacts.js';
import { parsePdb } from '../../../app/src/domains/molecules/pdb.js';
import { analyseNetwork } from '../../../app/src/domains/networks/analysis.js';
import { isNetwork } from '../../../app/src/domains/networks/network.js';
import { readTable } from '../../../app/src/domains/scientific.js';
import { signalSeries } from '../../../app/src/domains/signals/series.js';
import { isEpisode, runEpisode } from '../../../app/src/domains/simulation/episode.js';
import { EpisodeReplay } from '../../../app/src/domains/simulation/replay.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import { readArchive } from '../../../app/src/projects/archive.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const signal = new AbortController().signal;
const graph = (ids, pairs, directed = false) => ({
    version: 1,
    directed,
    nodes: ids.map((id) => ({ id })),
    edges: pairs.map(([source, target, weight], i) => ({ id: `e${i}`, source, target, weight })),
});
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);
async function load(id) {
    const files = await readArchive(
        new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text());
    const base = `projects/${project.id}/lyrelabs/`;
    const [data] = await projectDatasets(files, base);
    const lab = await readLaboratoryArchive(files, project.id);
    const sample = (id, name) => {
        const record = data.records.find((r) => r.id === id);
        const asset = name ? record.assets.find((a) => a.name === name) : record.assets[0];
        return { ...asset, blob: projectAsset(files, base, asset.hash) };
    };
    return { data, lab, sample };
}

test('weak network analysis has exact path centrality, reciprocal strengths and isolated nodes', () => {
    const g = graph(
        ['a', 'b', 'c', 'd'],
        [
            ['a', 'b', 2],
            ['b', 'a', 3],
            ['b', 'c', 1],
        ],
        true,
    );
    const { report, layout, ranking } = analyseNetwork(g);
    assert.ok(isNetwork(layout) && isGraphFigure(ranking));
    const rows = Object.fromEntries(report.ranking.map((r) => [r.id, r]));
    near(rows.b.betweenness, 1 / 3);
    near(rows.a.betweenness, 0);
    near(rows.b.harmonicCloseness, 2 / 3);
    near(rows.a.harmonicCloseness, 0.5);
    assert.equal(rows.a.strength, 5);
    assert.equal(rows.b.strength, 6);
    assert.equal(rows.d.strength, 0);
    assert.equal(report.components, 2);
    assert.equal(report.weakEdges, 2);
    assert.deepEqual(layout.edges, g.edges);
    assert.equal(g.nodes[0].position, undefined);
});

test('community layout separates two triangles with one bridge and is deterministic', () => {
    const g = graph(
        ['a', 'b', 'c', 'd', 'e', 'f'],
        [
            ['a', 'b', 1],
            ['a', 'c', 1],
            ['b', 'c', 1],
            ['c', 'd', 1],
            ['d', 'e', 1],
            ['d', 'f', 1],
            ['e', 'f', 1],
        ],
    );
    const a = analyseNetwork(g),
        b = analyseNetwork({ ...g, nodes: [...g.nodes].reverse(), edges: [...g.edges].reverse() });
    assert.equal(a.report.communities, 2);
    near(a.report.modularity, 5 / 14);
    assert.deepEqual(a.report, b.report);
    assert.ok(isNetwork(a.layout));
    const rows = Object.fromEntries(a.report.ranking.map((r) => [r.id, r]));
    assert.equal(rows.a.community, rows.c.community);
    assert.equal(rows.d.community, rows.f.community);
    assert.notEqual(rows.c.community, rows.d.community);
});

test('Les Misérables source and saved community graph match live Flow results', async () => {
    const { data, lab, sample } = await load('relationship-network-starter');
    assert.equal(data.records.length, 10);
    const source = JSON.parse(await sample('les-miserables').blob.text());
    assert.equal(source.nodes.length, 77);
    assert.equal(source.edges.length, 254);
    const original = JSON.parse(
        await readFile('examples/sources/scientific/les-miserables-network.json', 'utf8'),
    );
    assert.deepEqual(
        source.edges.map((e) => [e.source, e.target, e.weight]),
        original.coappearances,
    );
    const flow = lab.workflow.flows.find((f) => f.id === 'analyse-network-communities');
    const registry = createNodeRegistry(),
        asset = sample('les-miserables');
    const run = await executeFlow(flow, registry, signal, {
        inputs: { sample: { type: 'asset', value: asset } },
    });
    assert.deepEqual(
        run.outputs.get('analysis').layout.value,
        JSON.parse(await sample('les-miserables-communities').blob.text()),
    );
    assert.ok(isGraphFigure(run.outputs.get('analysis').ranking.value));
});

test('all Crambin residue distances agree with an independent atom pair loop; live Flow matches previews', async () => {
    const { data, lab, sample } = await load('molecular-structure-starter');
    assert.equal(data.records.length, 3);
    const pdb = await sample('molecule').blob.text();
    const structure = parsePdb(pdb);
    assert.equal(structure.atoms.length, 327);
    const result = residueContacts(structure, 0, 46, 4.5);
    const values = JSON.parse(await sample('residue-distances').blob.text()).values;
    const binary = JSON.parse(await sample('residue-contacts').blob.text()).values;
    for (const id of ['residue-distances', 'residue-contacts']) {
        const grid = await readGridField(sample(id), signal);
        assert.deepEqual(grid.dimensions, [46, 46, 1]);
    }
    const groups = Array.from({ length: 46 }, (_, i) =>
        structure.atoms.filter((a) => Number(a.residueNumber) === i + 1),
    );
    for (let i = 0; i < 46; i++)
        for (let j = 0; j < 46; j++) {
            let expected = i === j ? 0 : Infinity;
            if (i !== j)
                for (const a of groups[i])
                    for (const b of groups[j])
                        expected = Math.min(
                            expected,
                            Math.hypot(...a.position.map((v, k) => v - b.position[k])),
                        );
            near(values[i * 46 + j], expected);
            assert.equal(binary[i * 46 + j], Number(i !== j && expected <= 4.5));
        }
    assert.ok(isGraphFigure(result.figure));
    assert.equal(result.report.contacts.length, binary.reduce((a, b) => a + b, 0) / 2);
    const flow = lab.workflow.flows.find((f) => f.id === 'analyse-residue-contacts');
    const registry = createNodeRegistry(),
        asset = sample('molecule');
    const run = await executeFlow(flow, registry, signal, {
        inputs: { sample: { type: 'asset', value: asset } },
    });
    assert.deepEqual(run.outputs.get('contacts').report.value, result.report);
    assert.throws(() => residueContacts(structure, 0, 101, 4.5));
});

for (const [id, expected] of [['continuous-arena-starter', 6]])
    test(`${id} replays each saved control benchmark and matches telemetry`, async () => {
        const { data, lab, sample } = await load(id);
        const records = data.records.filter((r) => r.assets[0].name.endsWith('.episode.json'));
        assert.equal(records.length, expected);
        for (const record of records) {
            const episode = JSON.parse(await sample(record.id).blob.text());
            assert.ok(isEpisode(episode));
            assert.deepEqual(
                await runEpisode(episode.initial.scenario, episode.actions, signal),
                episode,
            );
            const telemetry = sample(record.id, `${record.id}.signals.csv`);
            assert.equal(automaticViewport(telemetry).id, 'signals.stacked');
            const series = signalSeries(await readTable(telemetry, signal));
            assert.equal(series.time.length, episode.actions.length + 1);
            const rows = (await telemetry.blob.text())
                .trim()
                .split('\n')
                .slice(1)
                .map((l) => l.split(',').map(Number));
            const replay = new EpisodeReplay(episode);
            assert.equal(rows.length, replay.length + 1);
            const dt = episode.initial.scenario.config.stepSeconds;
            for (let i = 0; i < rows.length; i++) {
                const snap = await replay.seek(i, signal);
                near(rows[i][0], i * dt);
                assert.deepEqual(rows[i].slice(1), snap.state.flat());
            }
        }
        assert.ok(lab.workflow.flows.length >= 3);
    });

import { trainContinuous } from '../../../app/src/domains/simulation/continuous-learning.js';
import { trainingFigure } from '../../../app/src/recipes/packages/lyrelabs.continuous-learning/nodes.js';

test('continuous learning archive contains three independently reproducible policy studies', async () => {
    const { data, lab, sample } = await load('continuous-learning-starter');
    assert.equal(data.records.length, 9);
    const flow = lab.workflow.flows.find((f) => f.id === 'learn-arena');
    const options = flow.nodes.find((n) => n.type === 'simulation.train-continuous').settings;
    for (const [name, scenarioId] of [
        ['nominal', 'sample'],
        ['crossing', 'crossing'],
        ['offset-barriers', 'offset-barriers'],
    ]) {
        const scenario = JSON.parse(await sample(scenarioId).blob.text());
        const trained = await trainContinuous(scenario, options, signal);
        const episode = JSON.parse(await sample(`${name}-episode`).blob.text());
        assert.deepEqual(
            await runEpisode(
                { ...scenario, seed: (scenario.seed + 1000) >>> 0 },
                [],
                signal,
                trained.policy,
            ),
            episode,
        );
        const graph = JSON.parse(await sample(`${name}-learning`).blob.text());
        assert.ok(isGraphFigure(graph));
        assert.deepEqual(graph, trainingFigure(trained));
        const telemetry = sample(`${name}-episode`, `${name}-telemetry.signals.csv`);
        assert.equal(automaticViewport(telemetry).id, 'signals.stacked');
        assert.equal(
            signalSeries(await readTable(telemetry, signal)).time.length,
            episode.actions.length + 1,
        );
        const rows = (await telemetry.blob.text())
            .trim()
            .split('\n')
            .slice(1)
            .map((l) => l.split(',').map(Number));
        const replay = new EpisodeReplay(episode);
        for (let i = 0; i < rows.length; i++) {
            const state = await replay.seek(i, signal);
            near(rows[i][0], i * scenario.config.stepSeconds);
            assert.deepEqual(rows[i].slice(1), state.state.flat());
        }
    }
});
