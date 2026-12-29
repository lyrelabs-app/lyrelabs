// tests/integration/datasets/public-releases.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { projectDatasetSchemaOptions } from '../../../app/src/datasets/authoring-schemas.js';
import {
    browserDatasetLimit,
    datasetTransfer,
    downloadFiles,
    largeBrowserDataset,
    publishedDatasets,
    verifyDatasetRelease,
} from '../../../app/src/datasets/download.js';
import { datasetReleases } from '../../../app/src/datasets/public-sources.js';
import {
    available,
    fixture,
    original,
    releases,
    transfer,
} from '../../helpers/dataset-release.mjs';

test('public cards are bound to enabled native schemas, original paths and pinned public files', () => {
    assert.equal(releases.length, datasetReleases.length);
    assert.ok(releases.length >= 28);
    assert.equal(new Set(releases.map((r) => r.release.filename)).size, releases.length);
    for (const { id, schema, release } of releases) {
        assert.equal(schema.table.path, release.filename);
        assert.match(
            release.url,
            /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[a-f0-9]{40}\//,
        );
        assert.ok(release.source.endsWith(release.filename));
        assert.match(release.sha256, /^[a-f0-9]{64}$/);
        assert.ok(Number.isSafeInteger(release.bytes) && release.bytes > 0);
        assert.ok(Number.isSafeInteger(release.records) && release.records > 0);
        assert.deepEqual(
            publishedDatasets(available.filter((row) => row.id === id)).map(
                (entry) => entry.release,
            ),
            [release],
        );
    }
    assert.deepEqual(publishedDatasets([]), []);
    const wrong = structuredClone(fixture);
    wrong.schema.table.path = 'other.csv';
    assert.deepEqual(publishedDatasets([wrong]), []);
});

test('a field can be narrowed or extended by selecting individual public schemas', () => {
    const cards = (overrides) =>
        publishedDatasets(
            projectDatasetSchemaOptions({
                enabled: ['astronomy'],
                custom: [],
                additions: {},
                ...overrides,
            }).nativeSchemas,
        ).map(({ id }) => id);
    const planets = { kind: 'data-schema', id: 'lyrelabs.planets@1' };
    const anscombe = { kind: 'data-schema', id: fixture.id };
    assert.ok(cards().includes(planets.id));
    assert.ok(!cards().includes(anscombe.id));
    const tailored = cards({ include: [anscombe], exclude: [planets] });
    assert.ok(tailored.includes(anscombe.id));
    assert.ok(!tailored.includes(planets.id));
});

test('large browser downloads warn above 50 MB and verify bytes like device and remote downloads', async () => {
    assert(!largeBrowserDataset(50_000_000));
    assert(largeBrowserDataset(50_000_001));
    const { schema, release } = releases.find((entry) => entry.release.bytes > browserDatasetLimit);
    const source = datasetTransfer(release, new AbortController().signal, () => {});
    let requests = 0;
    const fetcher = async () => {
        requests++;
        return new Response('truncated');
    };
    assert.throws(() => downloadFiles(source, fixture.schema, 'device', fetcher), /does not match/);
    for (const target of ['browser', 'device', 'remote']) {
        const { files } = downloadFiles(source, schema, target, fetcher);
        await assert.rejects(files.stream('../other.csv'), /Unknown file/);
        await assert.rejects(files.read(release.filename), /size or checksum/);
    }
    assert.equal(requests, 3);
});

test('downloads check the decoded byte count, the final digest, and cancellation', async () => {
    const { release, schema } = fixture;
    const requested = [];
    const signal = new AbortController().signal;
    const source = datasetTransfer(release, signal, (n) => requested.push(n));
    const { files } = downloadFiles(source, schema, 'browser', async (url, init) => {
        assert.equal(url, release.url);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        return new Response(
            new ReadableStream({
                start(c) {
                    c.enqueue(original.subarray(0, 27));
                    c.enqueue(original.subarray(27));
                    c.close();
                },
            }),
        );
    });
    const input = await files.read(release.filename);
    assert.equal(await input.text(), original.toString());
    assert.deepEqual(requested, [release.bytes]);
    await verifyDatasetRelease(release, new File([input], release.filename), signal);
    await assert.rejects(
        verifyDatasetRelease(release, new File([input], 'renamed.csv'), signal),
        /original/,
    );
    for (const invalid of [
        original.subarray(1),
        Buffer.alloc(original.length),
        Buffer.concat([original, original]),
    ]) {
        await assert.rejects(
            transfer('browser', invalid).files.read(release.filename),
            /size|checksum/,
        );
    }
    const abort = new AbortController();
    const pending = transfer(
        'device',
        new ReadableStream({
            start(c) {
                c.enqueue(original.subarray(0, 8));
            },
        }),
        abort,
    );
    const reader = (await pending.files.stream(release.filename)).stream().getReader();
    assert.equal((await reader.read()).value.byteLength, 8);
    abort.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
});
