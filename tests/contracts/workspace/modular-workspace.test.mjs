// tests/contracts/workspace/modular-workspace.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { validateAnnotations } from '../../../app/src/annotations/document.js';
import {
    annotationRange,
    annotationVisibleAt,
    duplicateAnnotation,
    editVertex,
    retimeAnnotation,
} from '../../../app/src/annotations/editing.js';
import { hashBlob } from '../../../app/src/data/assets.js';
import {
    segmentationEvaluation,
    transcriptionEvaluation,
} from '../../../app/src/evaluation/generic.js';
import {
    alignedTruth,
    isModelOutput,
    predictionValues,
    runPrediction,
} from '../../../app/src/evaluation/model-predictions.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { prepareModel } from '../../../app/src/models/definition.js';
import { runSavedModel } from '../../../app/src/models/run.js';
import { modelStarter } from '../../../app/src/models/starters.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import { registerSessionMode, sessionMode } from '../../../app/src/session/modes.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';

const hash = 'a'.repeat(64);
const box = {
    id: 'box',
    assetHash: hash,
    label: 'Target',
    geometry: {
        type: 'box',
        points: [
            [0.1, 0.2],
            [0.4, 0.5],
        ],
    },
    timeMs: 1000,
};
test('editable geometry and temporal duplication preserve source and original data', () => {
    const g = editVertex(box.geometry, 1, [0.7, 0.8]);
    assert.deepEqual(g.points, [
        [0.1, 0.2],
        [0.7, 0.8],
    ]);
    assert.deepEqual(box.geometry.points[1], [0.4, 0.5]);
    assert.throws(() => editVertex(box.geometry, 1, [0, 0]), /positive/);
    const ranged = retimeAnnotation({ ...box, geometry: g }, 1000, 3000, 9000);
    assert.deepEqual(annotationRange(ranged), { start: 1000, end: 3000 });
    assert.equal(annotationVisibleAt(ranged, 2500), true);
    assert.equal(annotationVisibleAt(ranged, 3000), false);
    const next = duplicateAnnotation(ranged, 'copy', 5000, 9000);
    assert.deepEqual(annotationRange(next), { start: 5000, end: 7000 });
    assert.equal(next.assetHash, hash);
    assert.throws(() => duplicateAnnotation(ranged, 'copy', 8000, 9000), /range/);
    assert.equal(validateAnnotations({ version: 1, items: [ranged, next] }).items.length, 2);
    assert.throws(
        () => validateAnnotations({ version: 1, items: [{ ...box, endTimeMs: 500 }] }),
        /range/,
    );
    const poly = editVertex(
        {
            type: 'polygon',
            points: [
                [0.1, 0.1],
                [0.4, 0.1],
                [0.4, 0.5],
            ],
        },
        1,
        [0.6, 0.2],
    );
    assert.deepEqual(poly.points[1], [0.6, 0.2]);
});
test('polygon and spatial range survive session archive and context round-trip', async () => {
    const sample = {
        name: 'clip.webm',
        mime: 'video/webm',
        blob: new Blob(['test'], { type: 'video/webm' }),
    };
    const h = await hashBlob(sample.blob);
    const a = {
        ...box,
        assetHash: h,
        geometry: {
            type: 'polygon',
            points: [
                [0.1, 0.1],
                [0.4, 0.1],
                [0.4, 0.5],
            ],
        },
        endTimeMs: 3000,
    };
    const context = {
        observations: [
            {
                id: 'obs-1',
                kind: 'text',
                label: 'Sample note',
                text: 'A meaningful observation',
                timeMs: 1000,
                referenceIds: [],
            },
        ],
        selected: ['obs-1'],
    };
    const row = await createViewerSession(sample, [a], sample.name, context);
    const saved = await unpackSession(await packSession(row));
    const reopened = await viewerSessionSample(saved);
    assert.deepEqual(reopened.viewerDraft.items, [a]);
    assert.deepEqual(reopened.viewerContext, context);
    assert.equal(
        sessionMode({ kind: 'viewer-session', sourceFormat: 'video', fixations: 0, tracks: 0 }).id,
        'video',
    );
    assert.equal(
        sessionMode({ kind: 'dataset-annotation', fixations: 0, tracks: 0 }).id,
        'dataset',
    );
    const remove = registerSessionMode(
        { id: 'robot-telemetry', name: 'Robot telemetry' },
        (m) => m.kind === 'robot-telemetry',
    );
    assert.equal(
        sessionMode({ kind: 'robot-telemetry', fixations: 0, tracks: 0 }).id,
        'robot-telemetry',
    );
    remove();
    assert.equal(sessionMode({ kind: 'robot-telemetry', fixations: 0, tracks: 0 }).id, 'analysis');
});
test('new registered tools decode class scores and numeric columns', async () => {
    const registry = createNodeRegistry();
    const run = (id, inputs, settings) => {
        const node = registry.get(id, 1);
        assert.ok(node.description);
        assert.ok(node.validateSettings(settings));
        return node.execute(inputs, settings, new AbortController().signal, { inputs: {} });
    };
    const tensors = {
        type: 'tensor.map',
        value: { scores: { dtype: 'float32', shape: [2, 3], data: [1, 4, 2, 5, 2, 1] } },
    };
    assert.equal(
        (await run('tensor.argmax', { tensors }, { name: 'scores' })).labels.value,
        '["1","0"]',
    );
    assert.equal(
        (await run('tensor.values', { tensors }, { name: 'scores' })).text.value,
        '[1,4,2,5,2,1]',
    );
    assert.equal(
        (
            await run(
                'tabular.numeric-column',
                {
                    table: {
                        type: 'tabular.table',
                        value: { columns: ['a'], rows: [['3'], ['4']] },
                    },
                },
                { name: 'a' },
            )
        ).text.value,
        '[3,4]',
    );
    assert.equal((await run('input.number', {}, { value: 7 })).number.value, 7);
    assert.equal(
        (await run('input.text-length', { text: { type: 'text', value: 'a😀' } }, {})).length.value,
        2,
    );
});
test('model evaluation requires explicitly typed decoded predictions and aligned references', () => {
    assert.deepEqual(
        [...alignedTruth('{"a":[1,2],"b":[3]}', ['a', 'b'], 'numeric')],
        [
            ['a', [1, 2]],
            ['b', [3]],
        ],
    );
    assert.throws(() => alignedTruth('{"a":[1]}', ['b'], 'numeric'), /Missing reference/);
    assert.throws(() => alignedTruth('{"a":[1]}', ['a', 'a'], 'numeric'), /uniquely/);
    assert.deepEqual(
        predictionValues(
            { type: 'tensor.map', value: { output: { dtype: 'int32', shape: [2], data: [1, 3] } } },
            'classification',
            'output',
        ),
        ['1', '3'],
    );
    assert.throws(
        () =>
            predictionValues(
                {
                    type: 'tensor.map',
                    value: { output: { dtype: 'float32', shape: [1], data: [0.2] } },
                },
                'classification',
                'output',
            ),
        /decoded/,
    );
});
test('workspace exposes one dataset route and scoped context controllers', () => {
    const plugins = readFileSync('src/components/app/PluginsPage.tsx', 'utf8');
    assert.doesNotMatch(plugins, /DatasetView|PluginWorkspacePages/);
    const pages = readFileSync('src/components/app/PluginWorkspacePages.tsx', 'utf8');
    assert.match(pages, /enabled.includes\(plugin.id\)/);
    const workspace = readFileSync('src/components/app/Workspace.tsx', 'utf8');
    assert.match(workspace, /workspacePagesFor/);
    assert.match(
        readFileSync('src/components/app/plugin-preferences.ts', 'utf8'),
        /pluginPageEnabled\(id, enabled\)/,
    );
    assert.match(readFileSync('src/components/chat/SampleContext.tsx', 'utf8'), /new ContextPanel/);
});

test('registered overlap and transcription metrics use explicit scientific definitions', () => {
    assert.deepEqual(segmentationEvaluation('[0,1,1,0]', '[0,1,0,1]'), {
        count: 4,
        iou: 1 / 3,
        dice: 0.5,
    });
    assert.deepEqual(segmentationEvaluation('[0]', '[0]'), { count: 1, iou: 1, dice: 1 });
    assert.throws(() => segmentationEvaluation('[2]', '[0]'), /binary/);
    const text = transcriptionEvaluation('["hello world"]', '["hello word"]');
    assert.equal(text.wer, 0.5);
    assert.equal(text.cer, 1 / 11);
    assert.throws(() => transcriptionEvaluation('[""]', '["x"]'), /at least one word/);
    const flow = {
        nodes: [
            { id: 'input', type: 'input.sample' },
            { id: 'model', type: 'model.onnx' },
            { id: 'decoder', type: 'tensor.argmax' },
        ],
        edges: [{ from: 'model', to: 'decoder' }],
    };
    assert.equal(isModelOutput(flow, 'input'), false);
    assert.equal(isModelOutput(flow, 'decoder'), true);
});

test('evaluation consumes model-derived outputs through the existing execution runtime', async () => {
    const registry = createNodeRegistry();
    const graph = new File(['test graph'], 'test.onnx');
    const model = await prepareModel(JSON.stringify(modelStarter('tensor')), registry, graph);
    const sample = {
        name: 'data.json',
        mime: 'application/json',
        blob: new Blob(['{"input":{"dtype":"float32","shape":[2],"data":[2,3]}}'], {
            type: 'application/json',
        }),
    };
    const run = await runSavedModel(
        model,
        sample,
        registry,
        {
            browser: async (graph, tensors, backend) => ({
                tensors: { output: { ...tensors.input, data: [4, 6] } },
                backend,
                sha256: await hashBlob(graph),
            }),
            chelys: () => assert.fail('unexpected external execution'),
        },
        new AbortController().signal,
    );
    assert.deepEqual(
        runPrediction(run, 'numeric', { node: 'model', port: 'tensors', tensor: 'output' }),
        [4, 6],
    );
    assert.throws(
        () => runPrediction(run, 'numeric', { node: 'source', port: 'text' }),
        /does not depend/,
    );
});
