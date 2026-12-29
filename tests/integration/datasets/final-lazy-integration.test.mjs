// tests/integration/datasets/final-lazy-integration.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { datasetSchema } from '../../../app/src/data/schema/defaults.js';
import {
    fileLayoutBackend,
    LazyLayout,
    writeLazyLayout,
} from '../../../app/src/data/schema/lazy.js';
import { sweepParts } from '../../../app/src/data/schema/maintenance.js';
import { queueSelectedBatchRows } from '../../../app/src/datasets/batch-rows.js';
import { datasetCollectionPolicy } from '../../../app/src/datasets/record-policy.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import {
    predictLinear,
    trainLinear,
} from '../../../app/src/recipes/packages/lyrelabs.dataset-learning/linear.js';
import { RemoteIndex } from '../../../app/src/storage/remote-index.js';

const config = {
    version: 1,
    id: 'training',
    name: 'Training',
    targetCount: 100,
    quotas: [{ modality: 'text', source: 'test', count: 100 }],
    settings: {},
};
const record = (i) => ({
    id: `r${i}`,
    modality: 'text',
    source: 'test',
    assets: [],
    fields: { x: i / 64, y: 2 * (i / 64) + 1 },
});
async function fixture(n) {
    const parts = new Map();
    async function* rows() {
        for (let i = 0; i < n; i++) yield record(i);
    }
    await writeLazyLayout(
        datasetSchema,
        { config, records: rows() },
        async (p, b) => parts.set(p, b),
        undefined,
        undefined,
        datasetCollectionPolicy,
    );
    return LazyLayout.open(
        fileLayoutBackend(
            async (p) => {
                assert(parts.has(p));
                return parts.get(p);
            },
            { policy: datasetCollectionPolicy },
        ),
    );
}
test('dataset training recipe is registered, learns in bounded batches and predicts', async () => {
    const engine = await fixture(128),
        records = await engine.collection('records');
    let max = 0;
    const original = records.batches.bind(records);
    records.batches = async function* (options) {
        for await (const b of original(options)) {
            max = Math.max(max, b.length);
            yield b;
        }
    };
    const model = await trainLinear(records, {
        features: ['fields.x'],
        target: 'fields.y',
        epochs: 30,
        batchSize: 16,
        learningRate: 0.1,
        seed: 5,
    });
    assert.equal(model.samples, 128);
    assert(max <= 16);
    assert(Math.abs(predictLinear(model, [1.5]) - 4) < 0.12);
    assert(createNodeRegistry().get('dataset.train-linear', 1));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        trainLinear(
            records,
            {
                features: ['fields.x'],
                target: 'fields.y',
                epochs: 1,
                batchSize: 16,
                learningRate: 0.1,
                seed: 5,
            },
            controller.signal,
        ),
        /abort/i,
    );
});
test('maintenance marks complete live set before deleting, aborts on stale revision', async () => {
    async function* live() {
        yield 'live1';
        yield 'live2';
    }
    async function* all() {
        yield 'live1';
        yield 'old1';
        yield 'live2';
        yield 'old2';
    }
    const removed = [];
    assert.deepEqual(
        await sweepParts(
            live(),
            all(),
            async (p) => removed.push(p),
            () => {},
        ),
        { removedParts: 2 },
    );
    assert.deepEqual(removed, ['old1', 'old2']);
    let checks = 0;
    removed.length = 0;
    await assert.rejects(
        sweepParts(
            live(),
            all(),
            async (p) => removed.push(p),
            () => {
                if (++checks === 2) throw Error('stale');
            },
        ),
        /stale/,
    );
    assert.deepEqual(removed, []);
    async function* broken() {
        yield 'live1';
        throw Error('missing index');
    }
    await assert.rejects(
        sweepParts(
            broken(),
            all(),
            async (p) => removed.push(p),
            () => {},
        ),
        /missing index/,
    );
    assert.deepEqual(removed, []);
});
test('remote compact index builds only final nodes and preserves all keys', async () => {
    const objects = new Map();
    let writes = 0;
    const client = {
        async request(op, fields, bytes) {
            if (op === 'putObject') {
                writes++;
                objects.set(fields.objectId, bytes);
                return { reply: {} };
            }
            return { bytes: objects.get(fields.objectId) };
        },
    };
    const index = new RemoteIndex(client, 'project');
    async function* entries() {
        for (let i = 0; i < 3000; i++) yield [`key${i}`, i];
    }
    const root = await index.buildCompact(entries());
    assert(writes < 300, `writes: ${writes}`);
    assert.equal(await index.get(root, 'key2999'), 2999);
    assert.equal(await index.get(root, 'key1'), 1);
    let count = 0;
    for await (const _entry of index.entries(root)) count++;
    assert.equal(count, 3000);
});
test('streamed media jobs are a persistent indexed collection, not configuration', async () => {
    const { schemaCodecs } = await import('../../../app/src/data/schema/layout.js');
    const { readDatasetPackage } = await import('../../../app/src/datasets/package.js');
    const { lazyDatasetEntries } = await import('../../../app/src/datasets/lazy-export.js');
    const cfg = {
        ...config,
        settings: {
            recipes: [
                {
                    id: 'recipe',
                    provider: 'test',
                    modality: 'text',
                    source: 'test',
                    options: {},
                    rows: [],
                },
            ],
        },
    };
    const files = new Map();
    await writeLazyLayout(
        datasetSchema,
        { config: cfg, records: [] },
        async (p, b) => files.set(p, b),
        undefined,
        undefined,
        datasetCollectionPolicy,
    );
    let publications = 0;
    const backend = fileLayoutBackend(
        async (p) => {
            assert(files.has(p), p);
            return files.get(p);
        },
        {
            policy: datasetCollectionPolicy,
            exists: async (p) => files.has(p),
            exclusive: async (work) => work(),
            stage: async (p, c, v) => files.set(p, await schemaCodecs.get(c).encode(v)),
            publish: async (_old, next) => {
                publications++;
                files.set(
                    'manifest.json',
                    await schemaCodecs
                        .get('json')
                        .encode({ format: 'lyrelabs-data/1', schema: next }),
                );
            },
        },
    );
    let layout = await LazyLayout.open(backend);
    const asset = { hash: 'a'.repeat(64), size: 1, mime: 'text/plain', name: 'a.txt' };
    async function* rows() {
        for (let i = 0; i < 600; i++) yield { ...record(i), assets: [asset] };
        yield { ...record(0), assets: [asset] };
    }
    const first = await queueSelectedBatchRows(layout, cfg, 'recipe', rows(), 'first', {});
    assert.deepEqual(first, { added: 600, skipped: 1 });
    assert.equal(publications, 1);
    assert.deepEqual(await layout.scalar('config'), cfg);
    layout = await LazyLayout.open(backend);
    const jobs = await layout.collection('mediaJobs');
    assert.equal(jobs.count, 600);
    assert.equal(await jobs.aggregate('recipe:recipe'), 600);
    const repeat = await queueSelectedBatchRows(layout, cfg, 'recipe', rows(), 'first', {});
    assert.deepEqual(repeat, { added: 0, skipped: 601 });
    assert.equal((await layout.collection('mediaJobs')).count, 600);
    const before = publications;
    async function* invalid() {
        yield { ...record(700), assets: [asset] };
        yield record(701);
    }
    await assert.rejects(
        queueSelectedBatchRows(layout, cfg, 'recipe', invalid(), 'first', {}),
        /Invalid number/,
    );
    assert.equal(publications, before);
    assert.equal((await layout.collection('mediaJobs')).count, 600);
    const exported = new Map();
    for await (const [path, blob] of lazyDatasetEntries(layout)) {
        assert(blob instanceof Blob);
        exported.set(path, blob);
    }
    const decoded = await readDatasetPackage(async (p) => exported.get(p));
    assert.equal(decoded.dataset.mediaJobs.length, 600);
    assert.deepEqual(decoded.dataset.config, cfg);
});
test('streaming JSON selects a nested array across chunks and validates the complete source', async () => {
    const { streamJsonRows } = await import('../../../app/src/data/schema/json-stream.js');
    const collect = async (iterable) => {
        const out = [];
        for await (const item of iterable) out.push(JSON.parse(JSON.stringify(item)));
        return out;
    };
    const rows = [
        { id: 'one', text: 'escaped " \\ newline\n', values: [null, 1, 2] },
        { id: 'two', text: 'x'.repeat(70000) },
    ];
    const blob = new Blob([
        JSON.stringify({
            ignore: Array.from({ length: 200 }, () => ({ x: 'skip' })),
            nested: { rows },
            suffix: true,
        }),
    ]);
    assert.deepEqual(await collect(streamJsonRows(blob, ['nested', 'rows'])), rows);
    assert.deepEqual(await collect(streamJsonRows(new Blob(['[1,true,null,"x"]']))), [
        1,
        true,
        null,
        'x',
    ]);
    assert.deepEqual(await collect(streamJsonRows(new Blob(['{"rows":[]}']), ['rows'])), []);
    for (const bad of ['[1,]', '[1]trailing', '{"rows":[1],"bad":[1,]}', '{"rows":[1],"rows":[2]}'])
        await assert.rejects(
            collect(streamJsonRows(new Blob([bad]), bad.startsWith('{') ? ['rows'] : [])),
        );
    await assert.rejects(
        collect(streamJsonRows(new Blob(['{"notRows":[]}']), ['rows'])),
        /not found/,
    );
});
test('record selections use one scan for unindexed and large selections, and reject revision changes', async () => {
    const { RecordSelection } = await import('../../../app/src/datasets/record-selection.js');
    const engine = await fixture(128),
        records = await engine.collection('records');
    let version = 'a',
        lookups = 0;
    const original = records.lookup.bind(records);
    records.lookup = async (...args) => {
        lookups++;
        return original(...args);
    };
    const source = {
        layout: { revision: async () => ({ key: 'selection', version }) },
        config,
        records,
    };
    const selection = new RecordSelection('training', async () => source);
    await selection.selectMatching({ modality: 'text' });
    assert.equal(selection.count, 128);
    await selection.set(['r1', 'r2'], false);
    assert.equal(selection.count, 126);
    let count = 0;
    for await (const row of selection.records()) {
        assert(!['r1', 'r2'].includes(row.id));
        count++;
    }
    assert.equal(count, 126);
    assert.equal(lookups, 0);
    version = 'b';
    await assert.rejects(selection.set(['r1'], true), /changed/);
    await selection.clear();
    assert.equal(selection.count, 0);
});
test('inline metadata export and import retain the media job collection', async () => {
    const { writeDatasetInline, openDatasetInline, datasetInline } = await import(
        '../../../app/src/datasets/inline.js'
    );
    const { withMediaJobs } = await import('../../../app/src/datasets/media-jobs.js');
    const { datasetRows } = await import('../../../app/src/datasets/local-layout.js');
    const job = { id: 'a'.repeat(64), recipeId: 'recipe', row: { id: `batch-${'a'.repeat(64)}` } };
    const data = { config, records: [record(0), record(1)], mediaJobs: [job] },
        parts = new Map();
    await writeLazyLayout(
        withMediaJobs(datasetSchema),
        data,
        async (p, b) => parts.set(p, b),
        undefined,
        undefined,
        datasetCollectionPolicy,
    );
    const layout = await LazyLayout.open(
        fileLayoutBackend(async (p) => parts.get(p), { policy: datasetCollectionPolicy }),
    );
    const chunks = [];
    await writeDatasetInline(layout, async (bytes) => chunks.push(bytes));
    const blob = new Blob(chunks);
    assert.deepEqual(JSON.parse(await blob.text()), datasetInline(data));
    const source = await openDatasetInline(blob, async () => {
        throw Error('Unexpected asset read');
    });
    const rows = [];
    for await (const { value } of source.records.scan()) rows.push(value);
    const jobs = [];
    for await (const { value } of source.mediaJobs.scan()) jobs.push(value);
    assert.deepEqual(JSON.parse(JSON.stringify(rows)), data.records);
    assert.deepEqual(JSON.parse(JSON.stringify(jobs)), data.mediaJobs);
    const { parts: local } = datasetRows('test', data);
    assert(local.some((part) => part.path.startsWith('indexes/mediaJobs/aggregates/')));
});
