// tests/integration/flows/compatibility-suites.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createFlowImporterRegistry } from '../../../app/src/flows/importer-catalogue.js';
import { decodeFmiXml } from '../../../app/src/recipes/packages/lyrelabs.import-fmi/flow-importers.js';
import { importPages } from '../../../scripts/docs/compatibility/report.mjs';
import {
    checkCase,
    checkSuites,
    suites,
    surveyImports,
} from '../../../scripts/docs/compatibility/runner.mjs';
import { digest, loadSource } from '../../../scripts/docs/compatibility/sources.mjs';
import {
    sampleOverview,
    sampleSection,
} from '../../../scripts/docs/compatibility/survey-report.mjs';

test('compatibility suites cover the installed import types with pinned sources and explicit aliases', async () => {
    const registered = createFlowImporterRegistry().list();
    const coverage = new Set();
    const names = new Set();
    const digests = new Map();
    for (const key of Object.keys(suites)) {
        const { default: cases } = await import(`../../../scripts/docs/compatibility/${key}.mjs`);
        assert.ok(cases.length);
        const inputs = new Set();
        for (const item of cases) {
            assert.ok(!names.has(item.id), item.id);
            names.add(item.id);
            assert.equal(typeof item.verify, 'function');
            const file = item.archive ?? item.files[0].name;
            // Extra companion files distinguish projects that share a main file.
            // A renamed copy alone should not inflate coverage of a given extension.
            const signature = [
                item.importer,
                file.slice(file.lastIndexOf('.')).toLowerCase(),
                ...item.files.map((f) => f.sha256).sort(),
            ].join(':');
            assert.ok(!inputs.has(signature), `Repeated input in ${item.id}`);
            inputs.add(signature);
            coverage.add(`${item.importer}${file.slice(file.lastIndexOf('.'))}`);
            for (const source of item.files) {
                const url = new URL(source.url);
                assert.equal(url.protocol, 'https:');
                // Publisher PDFs use stable filenames and the same content digest check.
                if (!['work2bewell.org', 'www.incharge.org'].includes(url.hostname))
                    assert.match(url.pathname, /\/[0-9a-f]{40}\//);
                assert.match(source.sha256, /^[0-9a-f]{64}$/);
                assert.equal(
                    decodeURIComponent(url.pathname.split('/').at(-1)),
                    source.upstreamName ?? source.name,
                );
                if (digests.has(source.url)) assert.equal(source.sha256, digests.get(source.url));
                digests.set(source.url, source.sha256);
            }
        }
    }
    for (const { id, extensions } of registered)
        for (const extension of extensions) {
            // The native declarative format is exercised by reimporting each MAT export.
            if (extension === '.omodel') continue;
            assert.ok(coverage.has(id + extension), id + extension);
        }
    for (const suffix of ['csv', 'tsv', 'xlsx'])
        assert.ok(coverage.has(`psychopy-table.${suffix}`));
    assert.ok(coverage.has('psychopy.psyexp'));
    await assert.rejects(
        checkSuites({ suite: '../unknown', offline: true }),
        /Unknown compatibility suite/,
    );
});

test('offline cases fail on missing or corrupt files and on semantic errors after a valid read', async (t) => {
    const cache = await mkdtemp(join(tmpdir(), 'lyrelabs-compat-'));
    t.after(() => rm(cache, { recursive: true, force: true }));
    const options = { cache, offline: true };
    const bytes = Buffer.from('id,value\nA,1\n');
    const source = {
        name: 'rows.csv',
        url: 'https://example.invalid/rows.csv',
        sha256: digest(bytes),
    };
    await assert.rejects(loadSource(source, options), /Missing cached source/);
    await writeFile(join(cache, source.sha256), 'corrupt');
    await assert.rejects(loadSource(source, options), /SHA-256 mismatch/);
    await writeFile(join(cache, source.sha256), bytes);
    await assert.rejects(loadSource(source, { ...options, refresh: true }), /either/);
    const item = {
        id: 'table',
        title: 'Table',
        format: 'CSV',
        features: 'One row',
        complexity: 'Simple',
        publisher: 'test',
        files: [source],
        importer: 'psychopy-table',
        verify({ inspection }) {
            assert.deepEqual(inspection.rows, [['A', '1']]);
            return '1 row';
        },
    };
    const checked = await checkCase(item, options);
    assert.equal(checked.bytes, bytes.length);
    const record = { ...source, bytes: bytes.length, kind: 'psychopy-table', detail: '1 row' };
    const sample = [
        { ...record, ok: true },
        { ...record, ok: true, partial: 'Section only' },
        { ...record, ok: false, detail: 'Invalid column' },
    ];
    const pages = importPages([
        { key: 'psychopy', title: suites.psychopy, rows: [checked], sample },
    ]);
    const summary = pages.get('import-compatibility.mdx');
    assert.match(summary, /66\.7%.*Full or partial imports \(2\/3\)/);
    const experiments = pages.get('import-results/experiments.mdx');
    assert.match(experiments, /Checks by extension.*1 `\.csv`/);
    assert.match(experiments, /1 row/);
    assert.ok(experiments.includes(source.sha256.slice(0, 16)));
    await assert.rejects(
        checkCase(
            {
                ...item,
                verify() {
                    throw Error('wrong cell');
                },
            },
            options,
        ),
        /wrong cell/,
    );
});

test('FMI uses declared Latin-1 encoding and rejects malformed UTF-8', () => {
    const before = Buffer.from(
        '<?xml version="1.0" encoding="ISO-8859-1"?><name>réseau</name>',
        'latin1',
    );
    assert.equal(decodeFmiXml(before), '<?xml version="1.0" encoding="UTF-8"?><name>réseau</name>');
    assert.throws(() => decodeFmiXml(new Uint8Array([0xff])));
});

test('standalone import failures keep their diagnostics and pinned source in the report', async () => {
    const cache = await mkdtemp(join(tmpdir(), 'lyrelabs-survey-'));
    try {
        const manifest = [];
        for (const [name, content] of [
            ['scores.csv', 'colour,correct\nred,1\n'],
            ['empty.csv', ''],
        ]) {
            const bytes = Buffer.from(content);
            const sha256 = digest(bytes);
            await writeFile(join(cache, sha256), bytes);
            manifest.push({
                name,
                url: `https://example.org/${name}`,
                sha256,
                kind: 'psychopy-table',
            });
        }
        const rows = await surveyImports(manifest, { cache, offline: true });
        assert.deepEqual(
            rows.map((r) => r.ok),
            [true, false],
        );
        assert.match(rows[1].detail, /empty|table|column|row|header|condition|data/i);
        const overview = sampleOverview(rows).join('\n');
        const detail = sampleSection(rows).join('\n');
        assert.match(overview, /1 opened and 1 (?:were|was) rejected/);
        assert.ok(
            detail.includes(`[${rows[1].name}](${rows[1].url})`) &&
                detail.includes(rows[1].sha256.slice(0, 12)),
        );
        assert.ok(detail.includes('Rejected') && detail.includes('Opened'));
        await writeFile(join(cache, manifest[1].sha256), 'unexpected data');
        await assert.rejects(surveyImports(manifest, { cache, offline: true }), /mismatch/);
    } finally {
        await rm(cache, { recursive: true, force: true });
    }
});

test('Builder surveys require a completed replay and verify every attached source', async () => {
    const cache = await mkdtemp(join(tmpdir(), 'lyrelabs-project-survey-'));
    async function source(name, body) {
        const hash = digest(Buffer.from(body));
        await writeFile(join(cache, hash), body);
        return { name, url: `https://example.org/${name}`, sha256: hash };
    }
    try {
        const builder = await source(
            'study.psyexp',
            `<PsychoPy2experiment><Settings/><Routines>
            <Routine name="display"><TextComponent name="word">
              <Param name="text" val="$word" updates="set every repeat"/>
              <Param name="stopVal" val="0.5"/>
            </TextComponent></Routine></Routines>
            <Flow><LoopInitiator name="trials" loopType="TrialHandler">
              <Param name="conditionsFile" val="trials.csv"/><Param name="nReps" val="1"/>
              <Param name="loopType" val="sequential"/>
            </LoopInitiator><Routine name="display"/><LoopTerminator name="trials"/></Flow>
        </PsychoPy2experiment>`,
        );
        const table = await source('trials.csv', 'word\napple\npear\n');
        const project = { ...builder, kind: 'psychopy', companions: [table] };
        const options = { offline: true, cache };
        const rows = await surveyImports([{ ...project, companions: [] }, project], options);
        assert.equal(rows[0].ok, false);
        assert.equal(rows[1].ok, true, rows[1].detail);
        assert.match(rows[1].detail, /2 presentations, 2 condition rows, 0 responses, 1000 ms/);
        const detail = sampleSection(rows).join('\n');
        assert.ok(detail.includes(table.sha256.slice(0, 12)) && detail.includes(table.url));
        await assert.rejects(
            surveyImports([{ ...project, replay: { frames: 1 } }], options),
            /Presentation count/,
        );
        await writeFile(join(cache, table.sha256), 'stale');
        await assert.rejects(surveyImports([project], options), /mismatch/);
    } finally {
        await rm(cache, { recursive: true, force: true });
    }
});

test('public survey keeps standalone failures alongside packaged simulation results', async (t) => {
    const cache = await mkdtemp(join(tmpdir(), 'modelica-project-'));
    t.after(() => rm(cache, { recursive: true, force: true }));
    async function source(name, content) {
        const sha256 = digest(Buffer.from(content));
        await writeFile(join(cache, sha256), content);
        return { name, url: `https://example.invalid/${name}`, sha256 };
    }
    const root = await source(
        'Library/package.mo',
        'package Library model Base Real y=2; end Base; end Library;',
    );
    const item = await source(
        'Device.mo',
        'within Library; model Device extends Base; equation assert(y>0,"not positive"); end Device;',
    );
    const entry = { ...item, kind: 'modelica' };
    const packaged = { ...entry, archivePath: 'Library/Device.mo', companions: [root] };
    const [alone, project] = await surveyImports([entry, packaged], { cache, offline: true });
    assert.equal(alone.ok, false);
    assert.match(alone.detail, /Unknown Modelica base class/);
    assert.equal(project.ok, true, project.detail);
    assert.match(project.detail, /ran with companions/);
    assert.ok(project.detail.includes(alone.detail));
});
