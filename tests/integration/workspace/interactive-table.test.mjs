// tests/integration/workspace/interactive-table.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { interactiveTableData, tableNumber } from '../../../app/src/domains/tabular/interactive.js';
import { openTablePages } from '../../../app/src/domains/tabular/paged.js';
import { tablePageNavigation } from '../../../app/src/viewers/renderers/table-pages.js';
import { automaticViewport } from '../../../app/src/viewers/viewport.js';

const sample = (text, name = 'measurements.csv') => {
    const blob = new Blob([text]);
    blob.text = blob.arrayBuffer = async () => {
        throw Error('Whole-file read');
    };
    return { name, mime: 'text/csv', blob };
};
const idle = async (navigation) => {
    if (!navigation.snapshot().busy) return;
    await new Promise((resolve) => {
        const unsubscribe = navigation.subscribe(() => {
            if (!navigation.snapshot().busy) {
                unsubscribe();
                resolve();
            }
        });
    });
};
test('small CSV routes to the bounded viewer and every page is reachable in source order', async () => {
    const input = sample(
        `time,value\n${Array.from({ length: 714 }, (_, i) => `${i},${i / 100}`).join('\n')}`,
    );
    assert.ok(input.blob.size < 500000);
    assert.equal(automaticViewport(input).id, 'tabular.paged');
    assert.equal(
        automaticViewport({ ...input, name: 'measurement.signals.csv' }).id,
        'signals.stacked',
    );
    const reader = openTablePages(input);
    const navigation = tablePageNavigation(reader, await reader.read(0));
    try {
        const rows = [];
        while (true) {
            const { page } = navigation.snapshot();
            const data = interactiveTableData(page.table, page.firstRow);
            rows.push(...data.rows);
            if (!navigation.step(1)) break;
            assert.equal(navigation.step(1), false);
            await idle(navigation);
        }
        assert.equal(rows.length, 714);
        assert.deepEqual(
            rows.map((row) => row.id),
            Array.from({ length: 714 }, (_, i) => String(i + 1)),
        );
        assert.equal(rows.at(-1).cells['1'], '7.13');
        assert.equal(navigation.snapshot().page.number, 2);
        assert.equal(navigation.step(-1), true);
        await idle(navigation);
        assert.equal(navigation.snapshot().page.firstRow, 256);
    } finally {
        navigation.dispose();
    }
    assert.equal(navigation.step(1), false);
});
test('shared page controller preserves current page when a scientific consumer rejects the next page', async () => {
    const reader = openTablePages(
        sample(`x\n${Array.from({ length: 600 }, (_, i) => i).join('\n')}`),
    );
    const first = await reader.read(0);
    const navigation = tablePageNavigation(reader, first, () => {
        throw Error('invalid signal');
    });
    try {
        assert.equal(navigation.step(1), true);
        await idle(navigation);
        assert.equal(navigation.snapshot().page, first);
        assert.match(navigation.snapshot().error, /invalid signal/);
    } finally {
        navigation.dispose();
    }
});
test('table adapter preserves duplicate rows, leading zeros, high precision text and original row identity', () => {
    const data = interactiveTableData(
        {
            columns: ['time', 'id', 'value', 'big'],
            rows: [
                ['0.123456789012345678', '0001', '1e-3', '9007199254740993'],
                ['0.123456789012345678', '0001', '1e-3', '9007199254740993'],
            ],
        },
        256,
    );
    assert.deepEqual(
        data.columns.map((c) => c.numeric),
        [true, false, true, false],
    );
    assert.deepEqual(
        data.rows.map((r) => r.id),
        ['257', '258'],
    );
    assert.equal(data.rows[0].cells['0'], '0.123456789012345678');
    assert.equal(data.rows[0].cells['1'], '0001');
    assert.equal(data.rows[0].cells['3'], '9007199254740993');
    assert.equal(tableNumber(''), undefined);
    assert.equal(tableNumber('1.2.3'), undefined);
    assert.equal(tableNumber('1e-3'), 0.001);
});
test('file and computed table presentations both use report table and source navigation, with no first-100 truncation', () => {
    const read = (path) => readFileSync(path, 'utf8');
    assert.match(read('src/components/results/InteractiveDataTable.tsx'), /<BenchmarkTable/);
    assert.match(
        read('src/components/results/TableViewportPresentation.tsx'),
        /<InteractiveDataTable/,
    );
    const artifacts = read('src/recipes/packages/lyrelabs.scientific-nodes/presentations.tsx');
    assert.match(artifacts, /<InteractiveDataTable/);
    assert.doesNotMatch(artifacts, /table\.rows\.slice\(0, 100\)/);
    assert.match(read('src/components/evaluation/BenchmarkTable.tsx'), /table-viewport-options/);
    assert.match(
        read('src/components/evaluation/BenchmarkTable.tsx'),
        /manualPagination: !!sourcePage/,
    );
});
