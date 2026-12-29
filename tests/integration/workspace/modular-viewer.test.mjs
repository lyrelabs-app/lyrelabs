// tests/integration/workspace/modular-viewer.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    detectionAnnotations,
    emptyAnnotations,
    modelAnnotations,
    replaceAssetAnnotations,
    VIEWER_FIELD,
    validateAnnotations,
} from '../../../app/src/annotations/document.js';
import { parseLaboratoryDefinition, withWorkflow } from '../../../app/src/projects/laboratory.js';
import { instantiateTemplate } from '../../../app/src/projects/templates.js';
import { standaloneWorkspace } from '../../../app/src/recipes/workspace.js';
import {
    applyAnnotation,
    createAnnotationSession,
    rebaseAnnotation,
    validateAnnotationSession,
} from '../../../app/src/session/annotation.js';
import { StreamScheduler } from '../../../app/src/streaming/scheduler.js';
import {
    compatibleTools,
    defaultViewerProfile,
    validateViewerProfile,
} from '../../../app/src/viewers/tools.js';

const hash = 'a'.repeat(64),
    other = 'b'.repeat(64);
const item = {
    id: 'box1',
    assetHash: hash,
    geometry: {
        type: 'box',
        points: [
            [0.1, 0.2],
            [0.5, 0.7],
        ],
    },
    label: 'cup',
    entity: 'object-1',
};
const transcript = {
    id: 'speech1',
    assetHash: other,
    geometry: { type: 'transcript', startMs: 100, endMs: 200, channels: ['Left', 'Right'] },
    label: 'hello',
};
const config = {
    version: 1,
    id: 'data',
    name: 'data',
    targetCount: 1,
    quotas: [{ modality: 'image', source: 'local', weight: 1 }],
};
const record = {
    id: 'r1',
    modality: 'image',
    source: 'local',
    fields: { independent: 'old' },
    assets: [
        { hash, name: 'image.png', mime: 'image/png', size: 100 },
        { hash: other, name: 'audio.wav', mime: 'audio/wav', size: 100 },
    ],
};
const document = { version: 1, items: [item, transcript] };
test('multi-asset annotations are validated, with normalized spatial and channel-aware temporal geometry', () => {
    assert.deepEqual(validateAnnotations(document, [hash, other]), document);
    assert.throws(() => validateAnnotations(document, [hash]));
    assert.throws(() => validateAnnotations({ version: 1, items: [item, item] }));
    assert.throws(() =>
        validateAnnotations({
            version: 1,
            items: [
                {
                    ...item,
                    geometry: {
                        type: 'box',
                        points: [
                            [0.5, 0],
                            [0.1, 0.4],
                        ],
                    },
                },
            ],
        }),
    );
    assert.throws(() =>
        validateAnnotations({
            version: 1,
            items: [{ ...transcript, geometry: { ...transcript.geometry, endMs: 10 } }],
        }),
    );
    assert.deepEqual(replaceAssetAnnotations(document, hash, []).items, [transcript]);
    assert.deepEqual(emptyAnnotations().items, []);
});
test('session publication merges independent metadata, rejects concurrent viewer edits and reloads published annotations', () => {
    const row = createAnnotationSession(config, record, null);
    row.annotation.viewer = document;
    validateAnnotationSession(row);
    const latest = { ...record, fields: { independent: 'changed' } };
    const published = applyAnnotation({ config, records: [latest] }, row.annotation, null)
        .records[0];
    assert.equal(published.fields.independent, 'changed');
    assert.deepEqual(published.fields[VIEWER_FIELD], document);
    assert.deepEqual(createAnnotationSession(config, published, null).annotation.viewer, document);
    assert.deepEqual(rebaseAnnotation(row.annotation, published).viewer, document);
    assert.throws(
        () =>
            applyAnnotation(
                {
                    config,
                    records: [
                        {
                            ...latest,
                            fields: { ...latest.fields, [VIEWER_FIELD]: emptyAnnotations() },
                        },
                    ],
                },
                row.annotation,
                null,
            ),
        /changed on another device/,
    );
});
test('model conversion verifies target hash and keeps review provenance', () => {
    const result = {
        sourceHash: hash,
        detections: [{ box: [0.1, 0.2, 0.3, 0.4], score: 0.9, classId: 4 }],
    };
    const annotations = detectionAnnotations(result, hash, 'run-1');
    assert.equal(annotations[0].derivedFrom, 'run-1');
    assert.equal(annotations[0].label, 'Class 4');
    assert.throws(() => detectionAnnotations(result, other, 'run-1'));
});
test('viewer profile filters defaults by input and survives workflow updates', () => {
    const p = defaultViewerProfile('vision');
    assert.equal(
        compatibleTools('audio', p).some((t) => t.id === 'box'),
        false,
    );
    assert.throws(() => validateViewerProfile({ version: 1, tools: ['box', 'box'] }));
    const base = instantiateTemplate('signals');
    const def = parseLaboratoryDefinition({ ...base, viewerProfile: p });
    assert.deepEqual(withWorkflow(def, standaloneWorkspace, base.workflow).viewerProfile, p);
});
test('live scheduler limits in-flight work, enforces sampling and cancels on stop', async () => {
    let finish;
    const timestamps = [];
    let signal;
    const scheduler = new StreamScheduler(
        100,
        async (_value, t, s) => {
            timestamps.push(t);
            signal = s;
            await new Promise((resolve) => {
                finish = resolve;
            });
        },
        () => assert.fail('unexpected error'),
    );
    assert.equal(scheduler.offer('frame', 0), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduler.offer('too soon', 20), false);
    assert.equal(scheduler.offer('busy', 200), false);
    assert.equal(scheduler.skipped, 1);
    scheduler.stop();
    assert.equal(signal.aborted, true);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduler.processed, 0);
    assert.equal(scheduler.offer('stopped', 300), false);
    assert.deepEqual(timestamps, [0]);
});

test('external model annotation contract supports combined segmentation and transcription', () => {
    const output = {
        sourceHash: hash,
        annotations: [
            {
                geometry: {
                    type: 'polygon',
                    points: [
                        [0, 0],
                        [0.5, 0.2],
                        [0.3, 0.5],
                    ],
                },
                label: 'object',
            },
            {
                geometry: { type: 'transcript', startMs: 100, endMs: 500, channels: ['Left'] },
                label: 'hello',
            },
        ],
    };
    assert.equal(modelAnnotations(output, hash, 'run').length, 2);
    assert.throws(() => modelAnnotations(output, other, 'run'));
    assert.throws(() => modelAnnotations({ sourceHash: 'bad', annotations: [] }, 'bad', 'run'));
});
