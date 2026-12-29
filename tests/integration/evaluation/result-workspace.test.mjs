// tests/integration/evaluation/result-workspace.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultChart } from '../../../app/src/evaluation/dashboard.js';
import { reportCopy } from '../../../app/src/evaluation/report-files.js';
import {
    chartBlob,
    dashboardEmbed,
    expandReport,
    exportHTML,
    exportMarkdown,
    renderMarkdown,
    reportReferences,
} from '../../../app/src/evaluation/result-export.js';
import { defaultTables, defaultTableView } from '../../../app/src/evaluation/result-workspace.js';
import { parseEvaluationRun } from '../../../app/src/evaluation/results.js';
import {
    projectFileResolver,
    verifyProjectSnapshot,
} from '../../../app/src/projects/project-files.js';
import { packFiles } from '../../../app/src/session/archive.js';

const report = {
    schema: 1,
    protocol: 'fixture',
    dataset: 'Fixture',
    startedAt: '2026-01-01T00:00:00Z',
    status: 'complete',
    rows: [
        {
            sample: 'a',
            reference: 'human',
            model: 'A',
            modelKey: 'a',
            metrics: { nss: 1, cc: 0.5 },
        },
    ],
    errors: [],
};
const view = {
    ...defaultTableView(),
    query: 'A.*',
    mode: 'regex',
    scope: 'configuration',
    highlight: true,
    filters: [{ id: 7, operator: 'gte', value: '0.5', column: 'nss' }],
    expanded: ['a'],
    sorting: [{ id: 'nss', desc: true }],
    visibility: { cc: false },
    pageSize: 10,
    pageIndex: 2,
    combine: 'any',
    advanced: true,
};
const workspace = {
    name: 'Independent dashboard',
    chartIds: [9, 4],
    tables: [
        { ...defaultTables()[0], id: 7, view },
        { ...defaultTables()[1], id: 8 },
    ],
    reports: [
        { id: 3, title: 'Methods', markdown: '# Methods\n\n{{chart:9}}\n\n{{table:7}}' },
        { id: 8, title: 'Discussion', markdown: '{{chart:4}}' },
    ],
    modelFilter: 'a',
    showPaired: false,
    paired: { first: 'a', second: 'b', metric: 'nss' },
};
const dashboard = {
    schema: 1,
    aggregation: 'sample',
    summaryLayout: 'matrix',
    charts: [
        { ...defaultChart('nss'), zoom: { x: [0.1, 0.7] }, position: { row: 4, column: 0 } },
        defaultChart('cc'),
    ],
    workspace,
};
const parse = (value) => parseEvaluationRun(JSON.stringify({ ...report, dashboard: value }));
test('portable result workspace restores independent tables, chart identities, zoom and Markdown reports', () => {
    const restored = parse(dashboard);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.dashboard)), dashboard);
    assert.deepEqual(restored.rows, report.rows);
    assert.deepEqual(
        parse({
            ...dashboard,
            charts: [],
            workspace: { ...workspace, chartIds: [], tables: [], reports: [] },
        }).dashboard.workspace.tables,
        [],
    );
});
test('linked reports carry only a scoped file project and content revision through result import', () => {
    const project = `report-${crypto.randomUUID()}`;
    const revision = 'a'.repeat(64);
    function restore(source) {
        const reports = [{ ...workspace.reports[0], source }];
        return parse({ ...dashboard, workspace: { ...workspace, reports } }).dashboard.workspace
            .reports[0];
    }
    assert.deepEqual(restore({ project, revision, path: '../other.md' }), {
        ...workspace.reports[0],
        source: { project, revision },
    });
    for (const invalid of [
        null,
        { project },
        { revision },
        { project: crypto.randomUUID(), revision },
        { project: `report-${'-'.repeat(36)}`, revision },
        { project: `${project}/other`, revision },
        { project, revision: 'g'.repeat(64) },
        { project, revision: revision.slice(1) },
    ]) {
        assert.throws(() => restore(invalid), /Invalid result workspace/);
    }
});
test('workspace rejects duplicate identities, invalid zoom, malformed table preferences and unsupported table types', () => {
    for (const invalid of [
        { chartIds: [9, 9] },
        { chartIds: [9] },
        { tables: [{ ...workspace.tables[0], kind: 'invalid' }] },
        { tables: [workspace.tables[0], workspace.tables[0]] },
        { reports: [workspace.reports[0], workspace.reports[0]] },
        { reports: [{ ...workspace.reports[0], markdown: 1 }] },
    ]) {
        assert.throws(
            () => parse({ ...dashboard, workspace: { ...workspace, ...invalid } }),
            /Invalid result workspace/,
        );
    }
    assert.throws(
        () =>
            parse({
                ...dashboard,
                workspace: {
                    ...workspace,
                    tables: [{ ...workspace.tables[0], view: { ...view, pageSize: 3 } }],
                },
            }),
        /Invalid table preferences/,
    );
    assert.throws(
        () =>
            parse({
                ...dashboard,
                charts: [{ ...dashboard.charts[0], zoom: { x: [1, 1] } }, dashboard.charts[1]],
            }),
        /Invalid chart zoom/,
    );
});
const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+r2mgAAAAASUVORK5CYII=';
const data = {
    name: '<script>bad</script>',
    description: 'Model comparisons',
    charts: [
        {
            id: 9,
            title: 'NSS <comparison>',
            image: png,
            placement: { id: 9, column: 1, row: 4, columns: 1, rows: 20 },
        },
    ],
    tables: [
        {
            id: 7,
            title: 'Metric matrix',
            columns: [{ label: 'Model' }, { label: 'NSS', group: 'Saliency' }],
            rows: [[{ text: 'A|B' }, { text: '1.000', best: true, coverage: '1 / 1' }]],
        },
    ],
    reports: workspace.reports,
    json: JSON.stringify(report),
    errors: ['<img src=x onerror=alert(1)>'],
};
test('HTML export keeps spatial positions, current table views, embedded results and inert Markdown/metadata', () => {
    const html = exportHTML(data);
    assert.match(html, /grid-column:13\/span 12;grid-row:5\/span 20/);
    assert.match(html, /colspan="1">Saliency/);
    assert.match(html, /<strong>1\.000<\/strong><small>1 \/ 1<\/small>/);
    assert.match(html, /chart 4 is unavailable/);
    assert.match(html, /Complete results JSON/);
    assert.doesNotMatch(html, /<script>|<img src=x/);
    assert.ok(html.includes(png));
    const preview = renderMarkdown(
        '## Results\n\n**Bold**\n\n<script>alert(1)</script>\n\n```\n{{chart:9}}\n```\n\n{{table:7}}',
        (kind, id) => dashboardEmbed(data, kind, id),
    );
    assert.match(preview, /<h2>Results<\/h2>/);
    assert.match(preview, /<strong>Bold<\/strong>/);
    assert.match(preview, /<pre><code>\{\{chart:9\}\}<\/code><\/pre>/);
    assert.match(preview, /<table>/);
    assert.doesNotMatch(preview, /<script>/);
    assert.throws(
        () =>
            exportHTML({
                ...data,
                charts: [{ ...data.charts[0], image: 'https://example.invalid' }],
            }),
        /Invalid generated chart image/,
    );
});
test('Markdown archive contains actual image assets and full raw results', async () => {
    const text = exportMarkdown(data);
    assert.match(text, /charts\/chart-9\.png/);
    assert.match(text, /A\\\|B/);
    assert.match(text, /\*\*1\.000\*\*/);
    assert.match(text, /\[chart 4 unavailable\]/);
    assert.match(text, /\[Complete results JSON\]\(results\.json\)/);
    const archive = await packFiles([
        ['evaluation.md', new Blob([text])],
        ['results.json', new Blob([data.json])],
        ['charts/chart-9.png', chartBlob(data.charts[0])],
    ]);
    const bytes = new Uint8Array(await archive.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], [80, 75, 3, 4]);
    assert.ok(new TextDecoder().decode(bytes).includes('charts/chart-9.png'));
});

test('Quarto packages only charts expanded by this report and preserves paired and formatted tables', async () => {
    const markdown = [
        '## Results',
        '{{chart:9}}',
        '{{table:7}}',
        '{{table:0}}',
        '{{chart:9}}',
        '{{chart:61}}',
        '{{table:81}}',
        'Example {{chart:4}}',
        '```md',
        '![sample](charts/chart-4.png)',
        '{{chart:4}}',
        '```',
    ].join('\r\n');
    const assets = {
        ...data,
        charts: [...data.charts, { ...data.charts[0], id: 4, image: 'unused' }],
        paired: { ...data.tables[0], id: 0, title: 'Paired differences' },
    };
    const report = { ...workspace.reports[0], markdown };
    const { path, snapshot } = await reportCopy(report, assets);
    assert.equal(path, 'report.qmd');
    const files = projectFileResolver(await verifyProjectSnapshot(snapshot));
    assert.deepEqual(files.list(), ['charts/chart-9.png', 'report.qmd']);
    const image = files.read('charts/chart-9.png');
    assert.equal(image.type, 'image/png');
    assert.deepEqual(
        Buffer.from(await image.arrayBuffer()),
        Buffer.from(png.split(',')[1], 'base64'),
    );
    const text = await files.read(path).text();
    assert.equal(text, expandReport(markdown, assets));
    assert.equal(text.split('](charts/chart-9.png)').length - 1, 2);
    assert.match(text, /### Metric matrix/);
    assert.match(text, /### Paired differences/);
    assert.ok(text.includes('| A\\|B | **1.000** (1 / 1) |'));
    assert.ok(text.includes('[chart 61 unavailable]\n[table 81 unavailable]'));
    assert.ok(text.includes('Example {{chart:4}}'));
    assert.doesNotMatch(text, /results\.json|data:image|fixture/);
    assert.equal(report.markdown, markdown);
    await assert.rejects(
        reportCopy({ ...report, markdown: '{{chart:4}}' }, assets),
        /Invalid generated chart image/,
    );
});

test('preview and report expansion agree on fenced examples and unmatched fences', () => {
    for (const example of [
        '```md\n{{chart:9}}\n```',
        '~~~\n{{chart:9}}\n```\n{{table:7}}\n~~~~',
        '````md\n```\n{{chart:9}}\n```\n````',
        '```\n```more\n{{table:7}}\n```',
    ]) {
        const source = `${example}\n{{chart:9}}`;
        const text = expandReport(source, data);
        assert.equal(text, `${example}\n![NSS &lt;comparison&gt;](charts/chart-9.png)`);
        const embeds = [];
        renderMarkdown(source, (kind, id) => {
            embeds.push([kind, id]);
            return '';
        });
        assert.deepEqual(embeds, [['chart', 9]]);
        assert.deepEqual(reportReferences(source), { chart: new Set([9]), table: new Set() });
    }
    const unfinished = '~~~md\n{{table:7}}';
    assert.equal(expandReport(unfinished, data), unfinished);
});

test('sizing and number format preferences survive independent dashboard round-trips', () => {
    const custom = {
        ...view,
        columnWidths: { configuration: 246, nss: 104 },
        numberFormat: { style: 'fixed', precision: 2 },
        columnFormats: {
            nss: { style: 'scientific', precision: 4 },
            cc: { style: 'percent', precision: 1 },
        },
    };
    const modified = {
        ...dashboard,
        workspace: {
            ...workspace,
            tables: [{ ...workspace.tables[0], view: custom }, ...workspace.tables.slice(1)],
            paired: { ...workspace.paired, view: custom },
        },
    };
    const restored = parse(modified);
    assert.deepEqual(restored.dashboard.workspace.tables[0].view, custom);
    assert.deepEqual(restored.dashboard.workspace.paired.view, custom);
    assert.deepEqual(restored.rows, report.rows);
    const { columnWidths, numberFormat, columnFormats, ...legacy } = view;
    const old = parse({
        ...dashboard,
        workspace: { ...workspace, tables: [{ ...workspace.tables[0], view: legacy }] },
    });
    assert.deepEqual(old.dashboard.workspace.tables[0].view, {
        ...legacy,
        columnWidths,
        numberFormat,
        columnFormats,
    });
    for (const invalid of [
        { columnWidths: { nss: 0 } },
        { columnWidths: { nss: 1001 } },
        { columnWidths: { nss: '100px' } },
        { numberFormat: { style: 'invalid', precision: 3 } },
        { numberFormat: { style: 'significant', precision: 0 } },
        { columnFormats: { nss: { style: 'fixed', precision: 13 } } },
    ]) {
        assert.throws(
            () =>
                parse({
                    ...dashboard,
                    workspace: {
                        ...workspace,
                        tables: [{ ...workspace.tables[0], view: { ...custom, ...invalid } }],
                    },
                }),
            /Invalid table/,
        );
    }
});

test('formatted exports preserve numeric presentation and bounded column widths', () => {
    const sized = {
        ...data,
        tables: [
            {
                ...data.tables[0],
                columns: [
                    { label: 'Model', width: 210 },
                    { label: 'NSS', width: 120, group: 'Saliency' },
                ],
                rows: [[{ text: 'A' }, { text: '1.23e+0', best: true }]],
            },
        ],
    };
    const html = exportHTML(sized);
    assert.match(html, /table-layout:fixed;width:330px/);
    assert.match(html, /<col style="width:210px"><col style="width:120px">/);
    assert.match(html, /<strong>1\.23e\+0<\/strong>/);
    assert.match(exportMarkdown(sized), /\*\*1\.23e\+0\*\*/);
    assert.match(html, /Complete results JSON/);
});

test('standalone LaTeX and Typst copies include only referenced assets and quote all values', async () => {
    const markdown = [
        '# Costs & benefits (50%)',
        '# Estimate',
        '1. A',
        '2. B',
        '',
        '**Best** [source](https://example.org/path?a=1&b=2) and `a_b`',
        '{{table:0}}',
        '{{chart:9}}',
        '{{chart:9}}',
        '~~~',
        '{{chart:4}}',
        '~~~',
        '\\input{private} and ]#read("private")',
    ].join('\n');
    const assets = {
        ...data,
        paired: { ...data.tables[0], id: 0, title: 'A & B', note: '95% interval' },
    };
    for (const [format, file] of [
        ['latex', 'report.tex'],
        ['typst', 'report.typ'],
    ]) {
        const { path, snapshot } = await reportCopy(
            { ...workspace.reports[0], markdown },
            assets,
            format,
        );
        const files = projectFileResolver(await verifyProjectSnapshot(snapshot));
        assert.equal(path, file);
        assert.deepEqual(files.list(), ['charts/chart-9.png', file]);
        const body = await files.read(file).text();
        assert.equal(body.split('charts/chart-9.png').length - 1, 2);
        assert.match(body, /Saliency \/ NSS/);
        assert.match(body, /1 \/ 1/);
        assert.doesNotMatch(body, /data:image|results\.json/);
        if (format === 'latex') {
            assert.ok(body.includes('\\textbackslash{}input\\{private\\} and ]\\#read("private")'));
            assert.ok(body.includes('95\\% interval'));
            assert.ok(body.includes('\\textbf{1.000}'));
            assert.ok(body.includes('\\href{https://example.org/path?a=1\\&b=2}'));
        } else {
            assert.ok(
                body.includes(`#text(${JSON.stringify('\\input{private} and ]#read("private")')})`),
            );
            assert.ok(body.includes('95% interval'));
            assert.ok(body.includes('#strong[#text("1.000")]'));
        }
        await assert.rejects(
            reportCopy({ ...workspace.reports[0], markdown: '{{chart:61}}' }, assets, format),
            /unavailable/,
        );
    }
});

test('report references are unique and checks travel with dashboard exports only', () => {
    const markdown = '{{table:0}}\n{{chart:1}}\n{{chart:1}}\n{{table:7}}\nExample {{chart:8}}';
    assert.deepEqual(reportReferences(markdown), { table: new Set([0, 7]), chart: new Set([1]) });
    const checks = {
        title: 'Regression checks',
        columns: [{ label: 'Status' }],
        rows: [[{ text: 'Outside tolerance' }]],
    };
    for (const writer of [exportMarkdown, exportHTML]) {
        assert.match(writer({ ...data, checks }), /Outside tolerance/);
        assert.doesNotMatch(writer(data), /Regression checks/);
    }
});
