// tests/examples/workspace/empirical-examples.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { openNativeTable } from '../../../app/src/datasets/native-table.js';
import { parseArchiveProject, readArchive } from '../../../app/src/projects/archive.js';
import { projectAsset, projectDatasets } from '../../helpers/schema-fixtures.mjs';

const recipe = JSON.parse(
    await readFile('src/recipes/packages/lyrelabs.dataset-layouts/recipe.json', 'utf8'),
);
for (const [id, name, schemaId, count, first, last] of [
    ['environmental-starter', 'elnino.csv', 'lyrelabs.elnino-observations@1', 61, '1950', '2010'],
    [
        'signal-inspection-starter',
        'sunspots.csv',
        'lyrelabs.sunspot-observations@1',
        309,
        '1700',
        '2008',
    ],
])
    test(`${id} contains verbatim empirical data and a native schema`, async () => {
        const original = await readFile(`examples/sources/scientific/${name}`);
        const files = await readArchive(
            new Blob([await readFile(`examples/projects/${id}/${id}.zip`)]),
        );
        const [project] = JSON.parse(await files.get('projects.json').text()).map(
            parseArchiveProject,
        );
        const base = `projects/${project.id}/lyrelabs/`;
        const [dataset] = await projectDatasets(files, base);
        const asset = dataset.records.flatMap((r) => r.assets).find((a) => a.name === name);
        assert.equal(asset.name, name);
        assert.deepEqual(
            Buffer.from(await projectAsset(files, base, asset.hash).arrayBuffer()),
            original,
        );
        const schema =
            id === 'environmental-starter'
                ? JSON.parse(
                      await readFile('examples/sources/scientific/elnino.schema.json', 'utf8'),
                  )
                : recipe.contributes.find((item) => item.id === schemaId).definition;
        const source = openNativeTable(schema, {
            async read(path) {
                assert.equal(path, name);
                return new Blob([original]);
            },
        });
        const rows = [];
        for await (const row of source.scan()) rows.push(row.value.record);
        assert.equal(rows.length, count);
        assert.equal(rows[0].id, first);
        assert.equal(rows.at(-1).id, last);
    });

import { readGridField } from '../../../app/src/domains/fields/grid.js';
import { readTable } from '../../../app/src/domains/scientific.js';
import { signalSeries } from '../../../app/src/domains/signals/series.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';

test('El Niño monthly signal and anomaly map agree with original annual observations', async () => {
    const files = await readArchive(
        new Blob([
            await readFile('examples/projects/environmental-starter/environmental-starter.zip'),
        ]),
    );
    const [project] = JSON.parse(await files.get('projects.json').text()).map(parseArchiveProject),
        base = `projects/${project.id}/lyrelabs/`;
    const [dataset] = await projectDatasets(files, base);
    const asset = (id) => {
        const a = dataset.records.find((r) => r.id === id).assets[0];
        return { ...a, blob: projectAsset(files, base, a.hash) };
    };
    const signal = new AbortController().signal;
    const monthly = asset('monthly'),
        field = asset('anomalies'),
        original = asset('original');
    assert.equal(automaticViewport(monthly).id, 'signals.stacked');
    assert.equal(automaticViewport(field).id, 'field.slice');
    assert.notEqual(automaticViewport(original)?.id, 'signals.stacked');
    const source = await readTable(original, signal),
        series = signalSeries(await readTable(monthly, signal));
    const grid = await readGridField(field, signal);
    assert.equal(series.time.length, 732);
    assert.deepEqual(grid.dimensions, [61, 12, 1]);
    for (let month = 0; month < 12; month++) {
        const temperatures = source.rows.map((row) => Number(row[month + 1]));
        const mean = temperatures.reduce((a, b) => a + b, 0) / 61;
        for (let year = 0; year < 61; year++) {
            const i = year * 12 + month,
                anomaly = temperatures[year] - mean;
            assert.equal(series.channels[0].values[i], temperatures[year]);
            assert.ok(Math.abs(series.channels[2].values[i] - anomaly) < 1e-10);
            assert.ok(Math.abs(grid.values[month * 61 + year] - anomaly) < 1e-10);
        }
    }
});
