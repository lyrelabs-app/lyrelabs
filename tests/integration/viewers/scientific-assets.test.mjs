// tests/integration/viewers/scientific-assets.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    assetFormat,
    previewText,
    readTextInput,
    TEXT_INPUT_LIMIT,
} from '../../../app/src/data/assets.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { executeFlow } from '../../../app/src/flows/execution.js';
import {
    clearFlowSample,
    sampleScope,
    selectedFlowSample,
    selectFlowSample,
} from '../../../app/src/flows/sample.js';
import { setProjectScope } from '../../../app/src/projects/scope.js';
import { parseRecipe, sequenceFileRecipe } from '../../../app/src/recipes/catalogue.js';

const input = (text, name = 'sequence.txt', mime = 'text/plain') => ({
    name,
    mime,
    blob: new Blob([text], { type: mime }),
});
const signal = () => new AbortController().signal;
const registry = createNodeRegistry();
const flow = sequenceFileRecipe.flows[0];

test('scientific files have bounded text previews without guessing explicit binary formats', async () => {
    for (const name of [
        'reads.fastq',
        'sequence.FASTA',
        'table.csv',
        'variants.vcf',
        'observation.json',
    ])
        assert.equal(assetFormat({ name, mime: 'application/octet-stream' }), 'text');
    assert.equal(assetFormat({ name: 'image.fits', mime: 'application/octet-stream' }), 'binary');
    assert.equal(assetFormat({ name: 'archive.csv', mime: 'application/zip' }), 'binary');
    assert.equal(assetFormat({ name: 'plot.png', mime: 'image/png' }), 'image');
    assert.equal(
        assetFormat({ name: 'sample.json', mime: 'application/json; charset=utf-8' }),
        'text',
    );
    assert.deepEqual(await previewText(new Blob(['abcdef']), 3), { text: 'abc', truncated: true });
    assert.deepEqual(await previewText(new Blob(['abc']), 3), { text: 'abc', truncated: false });
});

test('a runtime file sample feeds multiple analyses without serializing bytes into the recipe', async () => {
    const source = {
        ...input('AACCGGNN'),
        reference: { datasetId: 'data', recordId: 'record', hash: 'a'.repeat(64) },
    };
    const original = JSON.stringify(sequenceFileRecipe);
    const run = await executeFlow(flow, registry, signal(), {
        inputs: { sample: { type: 'asset', value: source } },
    });
    assert.equal(run.outputs.get('file').asset.value.reference.recordId, 'record');
    assert.equal(run.outputs.get('length').length.value, 8);
    assert.equal(run.outputs.get('gc').fraction.value, 4 / 6);
    assert.equal(JSON.stringify(sequenceFileRecipe), original);
    assert.deepEqual(parseRecipe(original, registry), sequenceFileRecipe);
    assert.ok(!original.includes('AACCGGNN'));
    await assert.rejects(executeFlow(flow, registry), /Select a sample file/);
    await assert.rejects(
        executeFlow(flow, registry, signal(), {
            inputs: { sample: { type: 'text', value: 'ACGT' } },
        }),
        /Invalid artifact for asset/,
    );
});

test('file inputs reject oversize, binary and invalid UTF-8 inputs without truncating execution data', async () => {
    await assert.rejects(
        readTextInput(input('A'.repeat(TEXT_INPUT_LIMIT + 1)), signal()),
        /exceeds/,
    );
    await assert.rejects(
        readTextInput(input('ACGT', 'data.fits', 'application/octet-stream'), signal()),
        /supported text/,
    );
    await assert.rejects(readTextInput(input('A\0CGT'), signal()), /Binary data/);
    await assert.rejects(readTextInput(input(new Uint8Array([0xff])), signal()), TypeError);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(readTextInput(input('ACGT'), controller.signal), { name: 'AbortError' });
});

test('selected samples do not cross project scopes; stale selections cannot replace the current sample', () => {
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    try {
        setProjectScope(a);
        const scope = sampleScope();
        const first = input('ACGT');
        selectFlowSample(first);
        assert.equal(selectedFlowSample(), first);
        setProjectScope(b);
        assert.equal(selectedFlowSample(), null);
        assert.throws(() => selectFlowSample(input('TTTT'), scope), /changed/);
        const second = input('CCCC');
        selectFlowSample(second);
        clearFlowSample(scope);
        assert.equal(selectedFlowSample(), second);
        clearFlowSample();
        assert.equal(selectedFlowSample(), null);
    } finally {
        setProjectScope(null);
    }
});
