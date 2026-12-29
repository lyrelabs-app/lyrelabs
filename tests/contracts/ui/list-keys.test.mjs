// tests/contracts/ui/list-keys.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const source = await readFile(
    new URL('../../../src/components/common/list-keys.ts', import.meta.url),
    'utf8',
);
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
});
const { withOccurrenceKeys } = await import(
    `data:text/javascript,${encodeURIComponent(outputText)}`
);

test('presentation keys preserve distinct records, duplicates and reorder identity', () => {
    const original = withOccurrenceKeys(['a', 'b', 'a'], (value) => value);
    assert.equal(new Set(original.map((row) => row.key)).size, 3);
    const reordered = withOccurrenceKeys(['b', 'a', 'a'], (value) => value);
    assert.deepEqual(
        reordered.map((row) => row.key),
        [original[1].key, original[0].key, original[2].key],
    );
    assert.deepEqual(
        reordered.map((row) => row.value),
        ['b', 'a', 'a'],
    );
});
