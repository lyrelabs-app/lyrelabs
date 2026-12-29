// tests/unit/viewers/preview-compatibility.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { parseFasta } from '../../../app/src/domains/genomics/fasta.js';
import { surveyDetail } from '../../../scripts/docs/viewers/browser.mjs';
import manifest from '../../../scripts/docs/viewers/manifest.mjs';
import survey from '../../../scripts/docs/viewers/public-sample.json' with { type: 'json' };
import { inspectViewer } from '../../../scripts/docs/viewers/read.mjs';
import { viewerKinds, viewerPages } from '../../../scripts/docs/viewers/report.mjs';
import { checkBatch } from '../../../scripts/docs/viewers/runner.mjs';

test('Viewer cases use pinned public sources, distinct primary files and independent digests', () => {
    const urls = new Set();
    for (const { files, expected, reject, browserOnly } of manifest) {
        assert(!urls.has(files[0].url));
        urls.add(files[0].url);
        assert.equal(new Set(files.map((f) => f.name)).size, files.length);
        for (const f of files) {
            assert.match(
                f.url,
                /^https:\/\/(?:raw\.githubusercontent\.com\/|media\.githubusercontent\.com\/media\/)[^/]+\/[^/]+\/[a-f0-9]{40}\//,
            );
            assert.match(f.sha256, /^[a-f0-9]{64}$/);
        }
        assert(Object.keys(expected).length > 0);
        if (expected.digest !== undefined) {
            assert.match(expected.digest, /^[a-f0-9]{64}$/);
            assert.notEqual(expected.digest, files[0].sha256);
        }
        if (reject) assert.equal(browserOnly, true);
    }
    const rows = manifest.map((fixture) => ({ fixture, bytes: 1 }));
    const pages = viewerPages({ rows, browser: true, skipped: 0 });
    const overview = pages.get('viewer-compatibility.mdx');
    const report = [...pages.values()].join('\n');
    assert.equal(pages.size, 8);
    for (const [name, detail] of pages) {
        if (!name.startsWith('viewer-results/')) continue;
        assert(overview.includes(`./${name}`));
        assert(detail.includes('../viewer-compatibility.mdx'));
        const slug = name.split('/').at(-1).replace('.mdx', '');
        assert.equal(detail.split('## ').length, viewerKinds(slug).length + 2);
        assert(detail.includes('## Sources'));
    }
    const local = rows.filter((r) => !r.fixture.browserOnly);
    const subset = viewerPages({
        rows: local,
        browser: false,
        skipped: rows.length - local.length,
    });
    assert(!subset.get('viewer-compatibility.mdx').includes('viewer-results/media.mdx'));
    const matches = rows.filter((r) => !r.fixture.reject);
    assert.ok(report.includes(`${matches.length} previews matched`));
    for (const { fixture } of rows)
        for (const file of fixture.files) assert.ok(report.includes(file.sha256.slice(0, 16)));
});

test('Preview checks cover sequence identity, order and content even at identical dimensions', async () => {
    const read = (s, name = 'bases.fasta') => inspectViewer('sequence', [new File([s], name)]);
    const original = await read('>first note\nacgt\n>second\nNA\n');
    assert.deepEqual(original, {
        records: 2,
        length: 6,
        digest: createHash('sha256').update('first\tACGT\nsecond\tNA').digest('hex'),
    });
    for (const altered of [
        '>first\nACGG\n>second\nNA',
        '>second\nNA\n>first\nACGT',
        '>other\nACGT\n>second\nNA',
    ]) {
        const decoded = await read(altered);
        assert.equal(decoded.length, original.length);
        assert.notEqual(decoded.digest, original.digest);
    }
    const repeated = '>first\nACGT\n>first\nNN';
    assert.deepEqual(await read(repeated), {
        records: 2,
        length: 6,
        digest: createHash('sha256').update('first\tACGT\nfirst\tNN').digest('hex'),
    });
    assert.throws(() => parseFasta(repeated), /unique identifiers/);
    await assert.rejects(read('>first\nACGT\n>first\n'), /nonempty/);
    await assert.rejects(read('>first\nACGT', 'bases.obj'), /preview unavailable/);
    await assert.rejects(inspectViewer('volume', [new File([new Uint8Array(128)], 'short.nii')]));
});

test('a group refresh writes a single result page and preserves the full report', () => {
    const kinds = viewerKinds('geometry');
    assert.ok(kinds.includes('cad'));
    assert.throws(() => viewerKinds('invalid'), /viewer group/);
    const rows = manifest
        .filter((f) => kinds.includes(f.kind))
        .map((fixture) => ({ fixture, bytes: 1 }));
    const pages = viewerPages({ rows, group: 'geometry', browser: true, skipped: 0 });
    assert.deepEqual([...pages.keys()], ['viewer-results/geometry.mdx']);
    assert.match(pages.values().next().value, /STEP/);
});

test('stalled preview batches split once, preserving every case and all semantic failures', async () => {
    const rows = [1, 2, 3, 4, 5];
    const stalled = () => assert.equal('Browser test timed out', 'OK');
    const groups = [];
    await checkBatch(rows, async (group) => {
        groups.push(group);
        if (group === rows) stalled();
    });
    assert.deepEqual(groups, [rows, [1, 2, 3], [4, 5]]);
    let calls = 0;
    await assert.rejects(
        checkBatch(rows, async () => {
            calls++;
            throw Error('Unexpected face count');
        }),
        /face count/,
    );
    assert.equal(calls, 1);
    await assert.rejects(checkBatch(rows, stalled), /Browser test timed out/);
});

test('Supplementary previews use pinned public files distinct from the scored corpus', () => {
    const urls = new Set(manifest.map((f) => f.files[0].url));
    const kinds = new Set(manifest.map((f) => f.kind));
    for (const { kind, name, url, sha256 } of survey) {
        assert.ok(name && kinds.has(kind), name);
        assert.ok(!urls.has(url), url);
        urls.add(url);
        assert.equal(new URL(url).protocol, 'https:');
        assert.match(sha256, /^[a-f0-9]{64}$/);
    }
    assert.equal(surveyDetail({ faces: 42, area: 5.28, bounds: [0, 0, 0, 1, 2, 3] }), '42 faces');
    assert.equal(surveyDetail({ shape: [2, 3], digest: 'abc' }), '2 × 3');
    assert.equal(
        surveyDetail({
            pages: [
                [300, 600],
                [300, 600],
            ],
        }),
        '2 pages',
    );
    assert.throws(() => surveyDetail({ bounds: [Infinity, NaN], faces: 1 }), /finite CAD/);
    assert.throws(() => surveyDetail({ digest: 'abc' }), /No preview measurements/);
});

test('A stalled supplementary reader is isolated and browser and transport failures stay fatal', async () => {
    const make = (name) => ({ fixture: { trial: true, files: [{ name }] } });
    const rows = ['a', 'b', 'c'].map(make);
    const attempts = [];
    await checkBatch(rows, async (group) => {
        attempts.push(group.map((row) => row.fixture.files[0].name).join(''));
        for (const row of group) {
            row.started = true;
            if (row === rows[1]) assert.equal('Browser test timed out', 'OK');
            row.ok = true;
        }
    });
    assert.deepEqual(attempts, ['abc', 'b', 'c']);
    assert.deepEqual(
        rows.map((row) => row.ok),
        [true, false, true],
    );
    assert.match(rows[1].detail, /timed out/);
    for (const error of ['Browser exited: 1', 'Browser test timed out', 'Could not read input']) {
        await assert.rejects(
            checkBatch([make('a')], async () => assert.equal(error, 'OK')),
            new RegExp(error),
        );
    }
});
