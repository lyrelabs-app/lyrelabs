// tests/examples/workspace/expert-example-data.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { readGridField } from '../../../app/src/domains/fields/grid.js';
import { readTable } from '../../../app/src/domains/scientific.js';
import { signalSeries } from '../../../app/src/domains/signals/series.js';
import { isVolumeSlice, readNifti, volumeSlice } from '../../../app/src/domains/volume/nifti.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { parseOffMesh } from '../../../app/src/viewers/off-mesh.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const signal = new AbortController().signal;
async function study(id) {
    const files = await readArchive(
        new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
    );
    const [p] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const base = `projects/${p.id}/lyrelabs/`;
    const [data] = await projectDatasets(files, base);
    return {
        records: data.records,
        asset(id, name) {
            const record = data.records.find((r) => r.id === id);
            const a = name ? record.assets.find((a) => a.name === name) : record.assets[0];
            return { ...a, blob: projectAsset(files, base, a.hash) };
        },
    };
}
test('expert signal previews are numeric, bounded and discoverable', async () => {
    for (const [id, count] of [
        ['npz-oddball-erp-starter', 173],
        ['psychopy-stroop-data-starter', 49],
        ['native-edf-alpha-starter', 2],
        ['native-sensor-logs-starter', 1],
        ['signal-inspection-starter', 4],
        ['acoustic-spectrogram-starter', 7],
    ]) {
        const s = await study(id);
        assert.equal(s.records.length, count);
        for (const r of s.records)
            for (const asset of r.assets.filter((a) => a.name.endsWith('.signals.csv'))) {
                const a = s.asset(r.id, asset.name);
                assert.equal(automaticViewport(a).id, 'signals.stacked');
                const series = signalSeries(await readTable(a, signal));
                assert.ok(series.time.length > 1);
            }
    }
});
test('real CT NIfTI preserves original bytes, dimensions, scaling, and derived fixed slice', async () => {
    const s = await study('voxel-volume-starter'),
        a = s.asset('ct-electrodes');
    assert.equal(s.records.length, 2);
    assert.equal(automaticViewport(a).id, 'volume.nifti');
    assert.deepEqual(
        Buffer.from(await a.blob.arrayBuffer()),
        await readFile('examples/sources/scientific/CT_Electrodes.nii.gz'),
    );
    const v = await readNifti(a, signal);
    assert.deepEqual(v.dimensions, [160, 232, 160]);
    assert.deepEqual(v.spacing, [
        1,
        Math.fround(0.8984370231628418),
        Math.fround(0.8984370231628418),
    ]);
    assert.equal(v.qformCode, 2);
    assert.equal(v.sformCode, 2);
    assert.ok(v.min < -900 && v.max > 1000);
    const slice = s.asset('central-slice');
    assert.equal(automaticViewport(slice).id, 'volume.slice');
    const fixed = JSON.parse(await slice.blob.text());
    assert.ok(isVolumeSlice(fixed));
    assert.deepEqual(fixed, volumeSlice(v, 2, 80));
});
test('measured stereo partial mesh retains invalid data mask and depth discontinuity limits', async () => {
    const s = await study('native-mesh-load-starter');
    const mesh = parseOffMesh(await s.asset('stereo-surface').blob.text());
    const d = await readGridField(s.asset('disparity'), signal),
        mask = await readGridField(s.asset('disparity-validity'), signal);
    assert.deepEqual(d.dimensions, [186, 125, 1]);
    assert.deepEqual(d.dimensions, mask.dimensions);
    let i = 0;
    for (let j = 0; j < mask.values.length; j++) {
        if (!mask.values[j]) {
            assert.equal(d.values[j], 0);
            continue;
        }
        const z = (994.978 * 193.001) / (d.values[j] + 31.086);
        assert.ok(Math.abs(mesh.positions[3 * i + 2] - z) < 0.001);
        i++;
    }
    assert.equal(i, mesh.positions.length / 3);
    assert.ok(i > 20000);
    assert.ok(mesh.indices.length / 3 > 30000);
    for (let j = 0; j < mesh.indices.length; j += 3) {
        const depths = [0, 1, 2].map((k) => mesh.positions[3 * mesh.indices[j + k] + 2]);
        assert.ok(Math.max(...depths) - Math.min(...depths) <= 0.080001 * Math.min(...depths));
    }
});

import { resolveMeshArchive } from '../../../app/src/data/mesh-resources.js';
import {
    evaluateCompletion,
    parseCompletionPolicy,
} from '../../../app/src/datasets/completion-policy.js';
import { nativeFormats } from '../../../app/src/datasets/native-registry.js';
import { readNetwork } from '../../../app/src/domains/networks/network.js';
import { readTaskManifest } from '../../../app/src/execution/tasks/descriptor.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeAcceptedFlow } from '../../../app/src/flows/execution.js';
import { readLaboratoryArchive } from '../../../app/src/projects/laboratory-archive.js';
import { readProjectFileArchive } from '../../../app/src/projects/project-file-archive.js';
import { projectFileResolver } from '../../../app/src/projects/project-files.js';

test('textured stereo mesh preserves OFF geometry, topology, and measured pixel-centre UVs', async () => {
    const s = await study('native-mesh-load-starter');
    const off = parseOffMesh(await s.asset('stereo-surface').blob.text());
    const resolved = await resolveMeshArchive(s.asset('stereo-textured'));
    assert.equal(resolved.name, 'mesh/motorcycle.obj');
    const texture = resolved.attachments.find((x) => x.name === 'textures/motorcycle_left.png');
    assert.deepEqual(
        await texture.blob.arrayBuffer(),
        await s.asset('stereo-left').blob.arrayBuffer(),
    );
    const mtl = resolved.attachments.find((x) => x.name === 'materials/motorcycle.mtl');
    assert.match(await mtl.blob.text(), /map_Kd \.\.\/textures\/motorcycle_left.png/);
    const lines = (await resolved.blob.text()).trim().split('\n'),
        positions = lines
            .filter((x) => x.startsWith('v '))
            .flatMap((x) => x.slice(2).split(' ').map(Number)),
        uv = lines.filter((x) => x.startsWith('vt ')).map((x) => x.slice(3).split(' ').map(Number));
    const indices = lines
        .filter((x) => x.startsWith('f '))
        .flatMap((x) =>
            x
                .slice(2)
                .split(' ')
                .map((p) => {
                    const [v, t] = p.split('/').map(Number);
                    assert.equal(v, t);
                    return v - 1;
                }),
        );
    assert.equal(positions.length, off.positions.length);
    assert.equal(uv.length, positions.length / 3);
    assert.deepEqual(indices, Array.from(off.indices));
    const mask = await readGridField(s.asset('disparity-validity'), signal);
    let i = 0;
    for (let j = 0; j < mask.values.length; j++)
        if (mask.values[j]) {
            const u = (j % 186) * 4,
                v = Math.floor(j / 186) * 4;
            assert.ok(Math.abs(uv[i][0] - (u + 0.5) / 741) < 1e-8);
            assert.ok(Math.abs(uv[i][1] - (1 - (v + 0.5) / 500)) < 1e-8);
            for (let axis = 0; axis < 3; axis++)
                assert.ok(Math.abs(positions[3 * i + axis] - off.positions[3 * i + axis]) < 0.001);
            i++;
        }
    assert.equal(i, uv.length);
});

test('Mauna Loa Zarr retains every original weekly observation and explicitly preserves all missing values', async () => {
    const id = 'native-zarr-temperature-starter',
        files = await readArchive(new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]));
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject),
        base = `projects/${project.id}/lyrelabs/`;
    const [data] = await projectDatasets(files, base);
    const histories = await readProjectFileArchive(files, `${base}file-projects/`);
    const history = histories.find((h) => h.head.id === 'mauna-loa-co2-source'),
        snapshot = history.snapshots.find((s) => s.revision === history.head.revision),
        resolver = projectFileResolver(snapshot);
    const original = await readFile('examples/sources/scientific/mauna-loa-co2.csv');
    assert.deepEqual(
        Buffer.from(await resolver.read('native/mauna-loa-co2.csv').arrayBuffer()),
        original,
    );
    const schemas = JSON.parse(
        await readFile('src/recipes/packages/lyrelabs.dataset-layouts/recipe.json', 'utf8'),
    ).contributes;
    const schema = (path) => {
        const s = structuredClone(
            schemas.find((s) => s.id === 'lyrelabs.native-zarr-v2@1').definition,
        );
        s.options.path = path;
        return s;
    };
    const io = {
        async read(path) {
            return resolver.read(`native/${path}`);
        },
        async open(path) {
            const blob = resolver.read(`native/${path}`);
            return { size: blob.size, read: async (o, n) => blob.slice(o, o + n) };
        },
    };
    const values = nativeFormats.open(schema('co2.zarr'), io),
        flags = nativeFormats.open(schema('observed.zarr'), io);
    const rows = original
        .toString()
        .trim()
        .split(/\r?\n/)
        .slice(1)
        .map((l) => l.split(','));
    assert.equal(rows.length, 2284);
    assert.equal(await values.count(), 18);
    assert.equal(await flags.count(), 18);
    let offset = 0,
        measured = 0,
        missing = 0;
    const yearTotals = new Map();
    for (let i = 0; i < 18; i++) {
        const v = (await values.openRecord(String(i))).record.fields.values,
            f = (await flags.openRecord(String(i))).record.fields.values;
        assert.equal(v.length, f.length);
        for (let j = 0; j < v.length; j++) {
            const [date, raw] = rows[offset++];
            const y = Number(date.slice(0, 4));
            const group = yearTotals.get(y) ?? { total: 0, observed: 0, sum: 0 };
            group.total++;
            if (raw) {
                assert.equal(v[j], Number(raw));
                assert.equal(f[j], 1);
                measured++;
                group.observed++;
                group.sum += Number(raw);
            } else {
                assert.equal(v[j], 'NaN');
                assert.equal(f[j], 0);
                missing++;
            }
            yearTotals.set(y, group);
        }
    }
    assert.equal(offset, 2284);
    assert.equal(measured, 2225);
    assert.equal(missing, 59);
    const s = await study(id),
        series = signalSeries(await readTable(s.asset('co2-annual'), signal)),
        coverage = signalSeries(await readTable(s.asset('co2-coverage'), signal));
    assert.equal(series.time.length, 44);
    assert.equal(coverage.time.length, 44);
    for (let i = 0; i < 44; i++) {
        const y = series.time[i],
            g = yearTotals.get(y);
        assert.ok(Math.abs(series.channels[0].values[i] - g.sum / g.observed) < 1e-9);
        assert.equal(coverage.channels[0].values[i], g.observed);
        assert.equal(coverage.channels[1].values[i], g.total - g.observed);
    }
    assert.equal(data.records.filter((r) => r.fields.recordKind === 'co2-year').length, 44);
    const row = data.records.find((r) => r.id === 'co2-1958'),
        p = parseCompletionPolicy(data.config.settings.completionPolicy);
    assert.equal(evaluateCompletion(row, p).status, 'pending');
    assert.equal(
        evaluateCompletion(
            { ...row, fields: { ...row.fields, disposition: 'excluded', reviewed: true } },
            p,
        ).status,
        'partial',
    );
    const lab = await readLaboratoryArchive(files, project.id),
        task = (await readTaskManifest(snapshot)).tasks[0],
        call = lab.workflow.flows.find((f) => f.id === 'verify-co2').nodes[0].call;
    assert.equal(call.revision, snapshot.revision);
    assert.equal(call.entry, task.id);
});

test('affiliation projections reproduce source attendance weights and run the actual network Flow', async () => {
    const original = JSON.parse(
            await readFile('examples/sources/scientific/davis-attendance.json', 'utf8'),
        ),
        s = await study('relationship-network-starter');
    const observed = await readNetwork(s.asset('davis-attendance'), signal),
        co = await readNetwork(s.asset('davis-coattendance'), signal),
        events = await readNetwork(s.asset('davis-event-overlap'), signal);
    assert.equal(observed.nodes.length, 32);
    assert.equal(observed.edges.length, 89);
    assert.deepEqual(
        observed.edges.map((e) => [e.source, e.target]),
        original.attendance,
    );
    for (const [g, ids, other, i] of [
        [co, original.participants, original.events, 0],
        [events, original.events, original.participants, 1],
    ]) {
        const weights = new Map(
            g.edges.map((e) => [[e.source, e.target].sort().join(':'), e.weight]),
        );
        let positive = 0;
        for (let a = 0; a < ids.length; a++)
            for (let b = a + 1; b < ids.length; b++) {
                const count = other.filter((n) =>
                    [ids[a], ids[b]].every((x) =>
                        original.attendance.some((r) => r[i] === x && r[1 - i] === n),
                    ),
                ).length;
                assert.equal(weights.get([ids[a], ids[b]].sort().join(':')) ?? 0, count);
                if (count) positive++;
            }
        assert.equal(positive, g.edges.length);
    }
    const id = 'relationship-network-starter',
        files = await readArchive(new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]));
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const lab = await readLaboratoryArchive(files, project.id),
        f = lab.workflow.flows.find((f) => f.id === 'inspect-selected-network');
    for (const key of ['davis-attendance', 'davis-coattendance', 'davis-event-overlap']) {
        const run = await executeAcceptedFlow(f, createNodeRegistry(), signal, {
            inputs: { sample: { type: 'asset', value: s.asset(key) } },
        });
        assert.ok(run.outputs.get('metrics').degree.value.traces.length);
    }
});

test('Crambin completion requires the three deposited distances plus human review', async () => {
    const id = 'molecular-structure-starter',
        files = await readArchive(new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]));
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const [dataset] = await projectDatasets(files, `projects/${project.id}/lyrelabs/`);
    const row = dataset.records[0],
        p = parseCompletionPolicy(dataset.config.settings.completionPolicy);
    assert.equal(evaluateCompletion(row, p).complete, 3);
    assert.equal(evaluateCompletion(row, p).total, 4);
    assert.equal(
        evaluateCompletion({ ...row, fields: { ...row.fields, structureReviewed: true } }, p)
            .status,
        'complete',
    );
});

test('measured EEG excerpt preserves source values, eye-state transitions and all native NPZ arrays', async () => {
    const id = 'npz-oddball-erp-starter';
    const files = await readArchive(
        new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject);
    const base = `projects/${project.id}/lyrelabs/`;
    const [data] = await projectDatasets(files, base);
    const histories = await readProjectFileArchive(files, `${base}file-projects/`);
    const history = histories.find((h) => h.head.id === 'eeg-eye-state-source');
    const snapshot = history.snapshots.find((s) => s.revision === history.head.revision);
    const resolver = projectFileResolver(snapshot);
    const original = await readFile('examples/sources/scientific/eeg-eye-state-excerpt.csv');
    const { createHash } = await import('node:crypto');
    assert.equal(
        createHash('sha256').update(original).digest('hex'),
        'dc8f85a10594ca8ae86cb5b9eec34046fb82e5202bd8f4cb9b6b6bc2555fa647',
    );
    assert.deepEqual(
        Buffer.from(await resolver.read('native/eeg-eye-state-excerpt.csv').arrayBuffer()),
        original,
    );
    const rows = original
        .toString()
        .trim()
        .split('\n')
        .slice(1)
        .map((r) => r.split(',').map(Number));
    assert.equal(rows.length, 768);
    assert.deepEqual(
        rows.filter((r, i) => i && r[5] !== rows[i - 1][5]).map((r) => r[0]),
        [871, 1336],
    );
    assert.equal(rows[248][4], 715897);
    const schemas = JSON.parse(
        await readFile('src/recipes/packages/lyrelabs.dataset-layouts/recipe.json', 'utf8'),
    ).contributes;
    const schema = structuredClone(
        schemas.find((s) => s.id === 'lyrelabs.native-npz-joined-epochs@1').definition,
    );
    schema.options = {
        path: 'eye-state.npz',
        array: 'epochs',
        aligned: ['eye_state', 'source_row'],
        shared: ['time_s'],
    };
    const native = nativeFormats.open(schema, {
        async read(path) {
            return resolver.read(`native/${path}`);
        },
        async open(path) {
            const b = resolver.read(`native/${path}`);
            return { size: b.size, read: async (o, n) => b.slice(o, o + n) };
        },
    });
    assert.equal(await native.count(), 6);
    const s = await study(id);
    const policy = parseCompletionPolicy(data.config.settings.completionPolicy);
    for (let w = 0; w < 6; w++) {
        const sample = (await native.openRecord(String(w))).record.fields;
        const block = rows.slice(w * 128, (w + 1) * 128);
        assert.deepEqual(sample.shape, [4, 128]);
        assert.deepEqual(
            sample.values,
            [1, 2, 3, 4].flatMap((c) => block.map((r) => r[c])),
        );
        assert.deepEqual(
            sample.arrays.eye_state.values,
            block.map((r) => r[5]),
        );
        assert.deepEqual(
            sample.arrays.source_row.values,
            block.map((r) => r[0]),
        );
        assert.deepEqual(
            sample.arrays.time_s.values,
            Array.from({ length: 128 }, (_, i) => i / 128),
        );
        const key = `eye-state-window-${String(w + 1).padStart(2, '0')}`;
        const series = signalSeries(await readTable(s.asset(key), signal));
        assert.deepEqual(
            series.channels.map((c) => c.values),
            [1, 2, 3, 4, 5].map((c) => block.map((r) => r[c])),
        );
        const record = data.records.find((r) => r.id === key);
        assert.equal(record.fields.simulated, false);
        assert.equal(evaluateCompletion(record, policy).status, 'pending');
    }
    const quality = signalSeries(await readTable(s.asset('eye-state-quality'), signal));
    assert.deepEqual(
        quality.channels[0].values,
        rows.map((r) => r[5]),
    );
    assert.equal(quality.channels[1].values[248], 1);
    const medians = [1, 2, 3, 4].map((c) => {
        const sorted = rows.map((r) => r[c]).sort((a, b) => a - b);
        return (sorted[383] + sorted[384]) / 2;
    });
    const flags = rows.map((r) => Number(medians.some((m, i) => Math.abs(r[i + 1] - m) > 1000)));
    assert.deepEqual(quality.channels[1].values, flags);
    const centered = signalSeries(await readTable(s.asset('eye-state-centered'), signal));
    const keep = rows.filter((_, i) => !flags[i]);
    assert.equal(centered.time.length, keep.length);
    assert.deepEqual(
        centered.channels.map((c) => c.values),
        medians.map((m, i) => keep.map((r) => r[i + 1] - m)),
    );
    const lab = await readLaboratoryArchive(files, project.id);
    const task = (await readTaskManifest(snapshot)).tasks[0];
    const call = lab.workflow.flows.find((f) => f.id === 'verify-eye-state').nodes[0].call;
    assert.equal(call.revision, snapshot.revision);
    assert.equal(call.entry, task.id);
});
