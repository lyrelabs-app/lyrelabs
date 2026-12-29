// tests/integration/datasets/dataset-profiles.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { VIEWER_FIELD } from '../../../app/src/annotations/document.js';
import { builtinCatalogue } from '../../../app/src/catalogue/builtins.js';
import { ResourceCatalogue } from '../../../app/src/catalogue/catalogue.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import { projectDatasetSchemaOptions } from '../../../app/src/datasets/authoring-schemas.js';
import {
    openTableDataset,
    readTableDataset,
    streamTableDataset,
    writeTableDataset,
} from '../../../app/src/datasets/mapping.js';
import { nativeFormats } from '../../../app/src/datasets/native-registry.js';
import { datasetReleases } from '../../../app/src/datasets/public-sources.js';

const resource = (name) =>
    builtinCatalogue.resource('data-schema', `lyrelabs.${name}@1`).definition;

function directory(blobs) {
    const files = new Map(Object.entries(blobs).map(([name, body]) => [name, new Blob([body])]));
    const reads = [];
    const io = {
        async *list() {
            yield* files.keys();
        },
        async read(path) {
            reads.push(path);
            if (!files.has(path)) throw Error(`Missing file: ${path}`);
            return files.get(path);
        },
        async replace(path, revision, write) {
            const parts = [];
            await write(async (bytes) => parts.push(bytes.slice()));
            assert.equal(await hashBlob(files.get(path)), revision);
            files.set(path, new Blob(parts));
        },
    };
    return { io, files, reads };
}
async function stream(schema, data) {
    const chunks = [];
    await streamTableDataset(
        schema,
        (async function* () {
            yield* data.records;
        })(),
        () => assert.fail(),
        () => assert.fail(),
        async (bytes) => chunks.push(bytes),
    );
    return new Blob(chunks);
}
test('Field, task and per-schema scope choices select the same inputs and outputs', () => {
    const selected = (enabled, overrides = {}) =>
        projectDatasetSchemaOptions({ enabled, custom: [], additions: {}, ...overrides });
    const key = 'lyrelabs.penguins@1';
    const ref = { kind: 'data-schema', id: key };
    for (const scope of [
        selected(['life-sciences']),
        selected(['ecological-surveys']),
        selected(['speech'], { include: [ref] }),
    ]) {
        const input = scope.nativeSchemas.find((row) => row.id === key);
        assert.ok(input);
        assert.deepEqual(
            scope.schemas.find((row) => row.id === key),
            input,
        );
    }
    for (const scope of [
        selected(['speech']),
        selected(['ecological-surveys'], { exclude: [ref] }),
    ]) {
        assert(![...scope.nativeSchemas, ...scope.schemas].some((row) => row.id === key));
    }
    assert(
        selected(['neuroscience']).nativeSchemas.some((row) => row.id === 'lyrelabs.bids-events@1'),
    );
    assert(!selected(['neuroscience']).nativeSchemas.some((row) => row.id === 'lyrelabs.stocks@1'));
    for (const { kind, definition, id } of builtinCatalogue.resources) {
        if (kind === 'data-schema' && definition?.format === 'lyrelabs-table-dataset/1')
            assert.equal(definition.config.settings.tableSchema, id);
    }
    for (const release of datasetReleases) {
        const definition = builtinCatalogue.resource('data-schema', release.id).definition;
        assert.equal(definition.config.settings.tableSchema, release.id);
        assert.equal(definition.table.path, release.filename);
        assert.deepEqual(nativeFormats.parse(definition), definition);
    }
});

test('Recipe aliases resolve saved dependencies and reject duplicate identities', () => {
    const data = {
        id: 'test.data',
        name: 'Data',
        version: '1.0.0',
        schemaVersion: 1,
        aliases: ['test.previous'],
        requires: [],
        contributes: [],
    };
    const other = {
        ...data,
        id: 'custom',
        aliases: [],
        requires: [{ id: 'test.previous', version: data.version }],
    };
    assert.equal(new ResourceCatalogue([data, other]).recipes.length, 2);
    assert.throws(
        () => new ResourceCatalogue([data, { ...data, id: 'test.previous', aliases: [] }]),
        /Duplicate recipe/,
    );
});

test('Ordinal tables preserve nulls, original columns, row addresses and field types on both writers', async () => {
    const profile = resource('penguins');
    const text =
        'species,island,bill_length_mm,bill_depth_mm,flipper_length_mm,body_mass_g,sex\nAdelie,A,42,12,180,3500,Male\nAdelie,B,,,,,\n';
    const { io } = directory({ 'penguins.csv': text });
    const { dataset } = await readTableDataset(profile, io.read);
    const [sample] = await Array.fromAsync(
        openTableDataset(profile, io.read).records.scan({ start: 1, end: 2 }),
    );
    assert.equal(sample.value.id, 'row-2');
    assert.equal(sample.value.fields.body_mass_g, null);
    assert.deepEqual(sample.value, dataset.records[1]);
    let table;
    await writeTableDataset(
        profile,
        dataset,
        () => assert.fail(),
        async (path, file) => {
            assert.equal(path, 'penguins.csv');
            table = file;
        },
    );
    assert.equal(await table.text(), text);
    assert.equal(await (await stream(profile, dataset)).text(), text);
    const blank = structuredClone(dataset);
    blank.records[0].fields.sex = '';
    await assert.rejects(stream(profile, blank), /reserved for null/);
    const edited = structuredClone(dataset);
    edited.records[0].fields.body_mass_g = '3500';
    await assert.rejects(stream(profile, edited), /Invalid mapped output/);
    edited.records[0].fields[VIEWER_FIELD] = { version: 1, items: [] };
    await assert.rejects(stream(profile, edited), /retain annotations/);
    await assert.rejects(
        stream(profile, { ...dataset, records: dataset.records.toReversed() }),
        /record order/,
    );
    await assert.rejects(
        readTableDataset(
            profile,
            async () =>
                new Blob([
                    text
                        .trim()
                        .split('\n')
                        .map((row) => `${row},unexpected`)
                        .join('\n'),
                ]),
        ),
        /Unexpected table columns/,
    );
});

test('An ordinal lookup stops at its row and still checks the header of an empty file', async () => {
    const { io, files } = directory({
        'flights.csv': 'year,month,passengers\n1949,Jan,112\n1949,Feb,invalid\n',
    });
    const source = nativeFormats.open(resource('flights'), io);
    assert.equal((await source.openRecord('row-1')).record.fields.passengers, 112);
    await assert.rejects(source.openRecord('row-2'), /Invalid/);
    files.set('flights.csv', new Blob(['month,passengers\n']));
    await assert.rejects(Array.fromAsync(source.scan()), /Unexpected table columns/);
});

test('Native field edits keep untouched values and reject append, stale snapshots and annotation fields', async () => {
    const text = 'year,month,passengers\n1949,Jan,00112\n1949,Feb,118\n';
    const { io, files } = directory({ 'flights.csv': text });
    const source = nativeFormats.open(resource('flights'), io);
    assert(source.capabilities.patch && !source.capabilities.append);
    const revision = await source.revision();
    const patch = { kind: 'patch', id: 'row-2', fields: { passengers: 119 } };
    await assert.rejects(
        source.change({ ...patch, fields: { annotation: 'hidden' } }, revision),
        /Unmapped/,
    );
    await assert.rejects(
        source.change({ kind: 'append', id: 'row-3', fields: {}, assets: [] }, revision),
        /Ordinal/,
    );
    assert.equal(await files.get('flights.csv').text(), text);
    await source.change(patch, revision);
    assert.equal(await files.get('flights.csv').text(), text.replace('118', '119'));
    await assert.rejects(source.change(patch, revision), /changed/);
});

test('Named tables read original gzip members without extracting an archive or duplicating records', async () => {
    const text = 'subject_id,gender,anchor_age,anchor_year,extra\n100,M,60,2199,example\n';
    const { io, files, reads } = directory({
        'hosp/patients.csv.gz': gzipSync(text),
        'hosp/diagnoses_icd.csv.gz': 'ignored',
    });
    const source = nativeFormats.open(resource('mimic-patients'), io);
    const [row] = await Array.fromAsync(source.scan());
    assert.equal(row.value.record.fields.columns.extra, 'example');
    assert.deepEqual(reads, ['hosp/patients.csv.gz']);
    files.set('hosp/patients.csv', new Blob([text]));
    await assert.rejects(Array.fromAsync(source.scan()), /Duplicate native table/);
});

test('Named metadata tables restrict files, retain optional columns and resolve media only on selection', async () => {
    const { io, reads, files } = directory({
        'participants.tsv': 'participant_id\nsub-01\n',
        'sub-01/eeg/sub-01_task-fix_events.tsv': 'onset\tduration\ttrial_type\n1\t1.2\tfixation\n',
        'validated.tsv': 'ignored\n',
        'train.tsv': 'client_id\tpath\tsentence\nspeaker\ttest.mp3\tHello\n',
        'clips/test.mp3': 'sample',
    });
    const events = nativeFormats.open(resource('bids-events'), io);
    const rows = await Array.fromAsync(events.scan());
    assert.equal(rows.length, 1);
    assert.equal(rows[0].value.record.fields.columns.trial_type, 'fixation');
    const voice = nativeFormats.open(resource('common-voice'), io);
    const [sample] = await Array.fromAsync(voice.scan());
    assert(!reads.includes('clips/test.mp3') && !reads.includes('participants.tsv'));
    assert.equal(sample.value.assets[0].path, 'clips/test.mp3');
    const resolved = await voice.openRecord(sample.value.record.id);
    assert.equal(resolved.record.assets[0].mime, 'audio/mpeg');
    assert.equal(await (await resolved.readAsset(resolved.record.assets[0])).text(), 'sample');
    files.set('train.tsv', new Blob(['client_id\tpath\tsentence\nspeaker\t../test.mp3\tHello\n']));
    await assert.rejects(Array.fromAsync(voice.scan()), /Invalid schema path/);
});
for (const [name, label, kind] of [
    ['yolo-boxes', '1 0.5 0.5 0.25 0.25\n', 'box'],
    ['yolo-polygons', '2 0 0 1 0 0 1\n', 'polygon'],
]) {
    test(`Paired ${name} files yield editable viewer annotations and a separate reviewed label export`, async () => {
        const image = 'images/train/pic.jpg';
        const annotation = 'labels/train/pic.txt';
        const { io, files, reads } = directory({ [image]: 'sample', [annotation]: label });
        const source = nativeFormats.open(resource(name), io);
        const [preview] = await Array.fromAsync(source.scan());
        assert.equal(reads.length, 0);
        const { record } = await source.openPreview(preview.value, 0);
        const [item] = record.fields[VIEWER_FIELD].items;
        assert.equal(item.assetHash, record.assets[0].hash);
        assert.equal(item.geometry.type, kind);
        assert.equal(await source.labelFile(record).file.text(), label);
        item.label = '8';
        const edited = source.labelFile(record);
        assert.equal(edited.name, 'pic.txt');
        assert.equal(await edited.file.text(), `8${label.slice(1)}`);
        assert.equal(await files.get(annotation).text(), label);
        item.label = 'person';
        assert.throws(() => source.labelFile(record), /class/);
        item.label = '1';
        item.reviewStatus = 'prediction';
        assert.throws(() => source.labelFile(record));
        files.set(annotation, new Blob(['5 0 5 3 9']));
        await assert.rejects(source.openRecord(image), /coordinate/);
    });
}

async function snapshot(schema, dataset) {
    let table;
    await writeTableDataset(
        schema,
        dataset,
        () => assert.fail('Unexpected asset'),
        async (path, file) => {
            assert.equal(path, schema.table.path);
            table = file;
        },
    );
    return table;
}

test('empty exact tables retain their declared header and reject unknown columns on either reader', async () => {
    for (const codec of ['csv', 'tsv']) {
        const schema = structuredClone(resource('flights'));
        schema.table.codec = codec;
        schema.table.path = `empty.${codec}`;
        const sep = codec === 'csv' ? ',' : '\t';
        const header = ['year', 'month', 'passengers'].join(sep);
        const read = async () => new Blob([header, '\n']);
        const wrong = async () => new Blob([header, sep, 'extra\n']);
        const { dataset } = await readTableDataset(schema, read);
        assert.deepEqual(dataset.records, []);
        for (const write of [snapshot, stream])
            assert.equal(await (await write(schema, dataset)).text(), `${header}\n`);
        await assert.rejects(readTableDataset(schema, wrong), /Unexpected table columns/);
        await assert.rejects(
            Array.fromAsync(openTableDataset(schema, wrong).records.scan()),
            /Unexpected table columns/,
        );
    }
});

test('JSON and JSONL preserve literal strings, empty strings, objects and nulls through both table writers', async () => {
    for (const codec of ['json', 'jsonl']) {
        const schema = structuredClone(resource('flights'));
        schema.table = { codec, path: `data.${codec}` };
        schema.record.fields = { value: { path: ['value'], type: 'json', nullable: true } };
        const values = [
            'false',
            '"quote"',
            '001',
            '',
            null,
            '{"a":1}',
            { key: ['a', false, 1, null] },
            true,
            0,
        ];
        const rows = values.map((value) => ({ value }));
        const read = async () =>
            new Blob([
                codec === 'json'
                    ? JSON.stringify(rows)
                    : rows.map((r) => JSON.stringify(r)).join('\n'),
            ]);
        const { dataset } = await readTableDataset(schema, read);
        assert.deepEqual(
            dataset.records.map((r) => r.fields),
            rows,
        );
        for (const write of [snapshot, stream]) {
            const file = await write(schema, dataset);
            const result = await Array.fromAsync(
                openTableDataset(schema, async () => file).records.scan(),
            );
            assert.deepEqual(structuredClone(result.map((r) => r.value.fields)), rows);
        }
    }
});

test('mapped outputs reject overlapping projections before changing the caller’s fields', async () => {
    const schema = structuredClone(resource('flights'));
    schema.table = { codec: 'json', path: 'metadata.json' };
    schema.record.fields = {
        metadata: { path: ['metadata'], type: 'json' },
        tag: { path: ['metadata', 'tag'], type: 'string' },
    };
    const { dataset } = await readTableDataset(
        schema,
        async () => new Blob(['[{"metadata":{"tag":"old"}}]']),
    );
    dataset.records[0].fields.metadata = {};
    dataset.records[0].fields.tag = 'new';
    for (const write of [snapshot, stream]) {
        await assert.rejects(write(schema, dataset), /Conflicting output selectors/);
        assert.deepEqual(dataset.records[0].fields.metadata, {});
    }
});

test('untyped delimited fields in exact profiles cannot silently turn a number or boolean into text', async () => {
    const schema = structuredClone(resource('flights'));
    schema.record.fields = { value: { path: ['value'] } };
    const { dataset } = await readTableDataset(schema, async () => new Blob(['value\n001\n']));
    for (const write of [snapshot, stream]) {
        dataset.records[0].fields.value = '001';
        assert.equal(await (await write(schema, dataset)).text(), 'value\n001\n');
        for (const value of [1, false, null]) {
            dataset.records[0].fields.value = value;
            await assert.rejects(write(schema, dataset), /Invalid mapped output/);
        }
    }
});
