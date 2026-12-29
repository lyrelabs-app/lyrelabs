// tests/integration/evaluation/viewer-fixation-evaluation.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hashBlob } from '../../../app/src/data/assets.js';
import {
    evaluateViewerFixations,
    fixationStreamChoices,
    importViewerFixations,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/viewer-fixations.js';
import { evaluateAttention } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation.js';
import {
    evaluationReportBlob,
    presentEvaluation,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation-report.js';
import { fixationCSV } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review.js';
import { annotationTrackChoices } from '../../../app/src/session/annotation-tracks.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import {
    bindSampleAnnotations,
    composeSourceCollection,
    sourceCollection,
} from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';

const file = (name = 'image.png', mime = 'image/png') => ({
    name,
    mime,
    blob: new Blob(['fixture'], { type: mime }),
});
const context = async (sample = file()) => ({
    sample,
    hash: await hashBlob(sample.blob),
    durationMs: 1000,
});
const point = (hash, id, streamId, extra = {}) => ({
    id,
    assetHash: hash,
    geometry: { type: 'fixation', points: [[0.5, 0.5]] },
    label: id,
    streamId,
    streamName: streamId,
    timeMs: 100,
    endTimeMs: 200,
    ...extra,
});

test('viewer CSV and draft evaluation reuse source-local metrics and export exact evaluated annotations', async () => {
    const source = await context();
    const reference = importViewerFixations(
        source,
        'timestamp,x,y,duration\n100,.5,.5,100',
        'Human',
    );
    const predicted = point(source.hash, 'prediction', 'model', {
        timeMs: 110,
        endTimeMs: 220,
        derivedFrom: 'model-output',
        reviewStatus: 'prediction',
    });
    const items = [...reference, predicted],
        id = reference[0].streamId;
    const result = evaluateViewerFixations(source, items, id, 'model', 20);
    assert.equal(result.basis, 'viewer-draft');
    assert.equal(result.matchedCount, 1);
    assert.equal(result.meanAbsoluteOnsetErrorMs, 10);
    assert.equal(result.meanAbsoluteDurationErrorMs, 10);
    assert.equal(result.mapNss, null);
    assert.deepEqual(result.annotations, items);
    assert.match(presentEvaluation(result).note, /Current annotation draft/);
    assert.equal(JSON.parse(await evaluationReportBlob(result).text()).source.hash, source.hash);
    predicted.geometry.points[0][0] = 1;
    assert.equal(result.annotations[1].geometry.points[0][0], 0.5);
    assert.equal(
        evaluateViewerFixations(source, items, id, 'model', 20).meanNormalizedDistance,
        0.5 / Math.SQRT2,
    );
    const saved = await createViewerSession(source.sample, items);
    const restored = await viewerSessionSample(await unpackSession(await packSession(saved)));
    assert.deepEqual(restored.viewerDraft.items, items);
});

test('evaluation rejects unreviewed references, untimed fixations and mismatched page visits', async () => {
    const sample = {
            ...file('doc.pdf', 'application/pdf'),
            viewerDocumentTimeline: {
                durationMs: 1000,
                visits: [
                    { page: 1, timeMs: 0 },
                    { page: 2, timeMs: 500 },
                ],
            },
        },
        source = await context(sample);
    assert.throws(
        () => importViewerFixations(source, 'timestamp,x,y\n100,.5,.5', 'Human'),
        /page column/,
    );
    assert.throws(
        () =>
            importViewerFixations(source, 'timestamp,x,y,page,duration\n450,.5,.5,1,100', 'Human'),
        /boundary/,
    );
    const refs = importViewerFixations(source, 'timestamp,x,y,page\n100,.5,.5,1', 'Human');
    const refId = refs[0].streamId,
        p = point(source.hash, 'p', 'model', { page: 1, reviewStatus: 'prediction' });
    assert.throws(
        () => evaluateViewerFixations(source, [...refs, p], 'model', refId, 20),
        /reviewed/,
    );
    assert.throws(
        () =>
            evaluateViewerFixations(
                source,
                [...refs, { ...p, timeMs: undefined, endTimeMs: undefined }],
                refId,
                'model',
                20,
            ),
        /millisecond/,
    );
    assert.throws(
        () => evaluateViewerFixations(source, [...refs, { ...p, page: 2 }], refId, 'model', 20),
        /page visit/,
    );
    assert.throws(
        () =>
            evaluateViewerFixations(
                source,
                [...refs, { ...p, endTimeMs: 501 }],
                refId,
                'model',
                20,
            ),
        /page visit/,
    );
    assert.equal(evaluateViewerFixations(source, [...refs, p], refId, 'model', 20).matchedCount, 1);
    assert.equal(
        fixationStreamChoices([
            {
                ...p,
                reviewStatus: undefined,
                observationInput: { sessionId: 'r', kind: 'fixation', index: 1 },
            },
        ])[0].reference,
        false,
    );
});

test('duplicate source bytes cannot mix reference or prediction streams', async () => {
    const root = await composeSourceCollection([
        { sample: file('a.png') },
        { sample: file('b.png') },
    ]);
    const [a, b] = sourceCollection(root).sources;
    const source = { sample: a.sample, hash: a.ref.hash, durationMs: 1000 };
    const refs = importViewerFixations(source, 'timestamp,x,y\n100,.5,.5', 'Human');
    assert.equal(refs[0].sourceInstanceId, a.ref.instanceId);
    const other = bindSampleAnnotations([point(b.ref.hash, 'other', 'model')], b.sample);
    assert.throws(
        () => evaluateViewerFixations(source, [...refs, ...other], refs[0].streamId, 'model', 20),
        /distinct streams/,
    );
    const prediction = bindSampleAnnotations([point(a.ref.hash, 'mine', 'model')], a.sample);
    const report = evaluateViewerFixations(
        source,
        [...refs, ...other, ...prediction],
        refs[0].streamId,
        'model',
        20,
    );
    assert.equal(report.source.instanceId, a.ref.instanceId);
    assert.equal(report.annotations.length, 2);
    assert.equal(
        annotationTrackChoices([...refs, ...other, ...prediction]).filter((t) => t.id === 'model')
            .length,
        2,
    );
});

test('native raw metric policy stays explicit and fixation CSV retains review coordinates safely', () => {
    const s = {
        kind: 'image',
        duration: 1000,
        tracks: [
            { id: 'ref', kind: 'measured' },
            { id: 'pred', kind: 'scanpath' },
        ],
        events: [
            { id: 'r', trackId: 'ref', x: 0, y: 0, timestamp: 10 },
            { id: 'p', trackId: 'pred', x: 1, y: 1, timestamp: 10 },
        ],
        edits: [{ fixationId: 'p', reviewX: 0, reviewY: 0, note: '=unsafe' }],
    };
    assert.equal(evaluateAttention(s, 'ref', 'pred').meanNormalizedDistance, 1);
    const csv = fixationCSV(s);
    assert.match(csv, /reviewDurationMs,reviewX,reviewY/);
    assert.match(csv, /"'=unsafe"/);
    assert.match(csv, /"0","0"$/);
});

test('recipe viewer inspectors discover compatible capabilities and reject undeclared or duplicate contributions', async () => {
    const { createInspectorRegistry } = await import(
        '../../../app/src/viewers/inspector-registry.js'
    );
    const { matchesFixationInspector } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/viewer-fixations.js'
    );
    const { builtinCatalogue } = await import('../../../app/src/catalogue/builtins.js');
    const id = 'evaluation.fixation-tracks',
        contribution = {
            recipeId: 'evaluations',
            declared: [id],
            definitions: [{ id, matches: matchesFixationInspector }],
        };
    const registry = createInspectorRegistry([contribution]);
    const ctx = {
        ...(await context()),
        format: 'image',
        ordered: false,
        customSurface: false,
        tools: ['fixation'],
        sourceItems: [],
        items: [],
        disabled: false,
        append: () => true,
    };
    assert.equal(registry.forSource(ctx).length, 1);
    assert.equal(registry.forSource({ ...ctx, ordered: true }).length, 0);
    assert.equal(registry.forSource({ ...ctx, customSurface: true }).length, 0);
    assert.equal(registry.forSource({ ...ctx, format: 'pdf' }).length, 0);
    assert.equal(
        registry.forSource({ ...ctx, tools: [], sourceItems: [point(ctx.hash, 'p', 'model')] })
            .length,
        1,
    );
    assert.throws(
        () => createInspectorRegistry([{ ...contribution, declared: [] }]),
        /Manifest and implementation differ/,
    );
    assert.throws(() => createInspectorRegistry([contribution, contribution]), /duplicate/);
    assert.ok(builtinCatalogue.resource('viewer-inspector', id));
});

test('viewer evaluation becomes a validated Results dashboard retaining immutable draft provenance', async () => {
    const { viewerFixationResult } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/viewer-fixations.js'
    );
    const { parseEvaluationRun } = await import('../../../app/src/evaluation/results.js');
    const source = await context(),
        reference = importViewerFixations(source, 'timestamp,x,y,duration\n100,.5,.5,100', 'Human'),
        p = point(source.hash, 'p', 'model');
    const report = evaluateViewerFixations(
        source,
        [...reference, p],
        reference[0].streamId,
        'model',
        50,
    );
    const result = viewerFixationResult(report),
        parsed = parseEvaluationRun(JSON.stringify(result));
    assert.equal(parsed.rows[0].metrics.match, 1);
    assert.equal(parsed.rows[0].details.source.hash, source.hash);
    assert.deepEqual(parsed.rows[0].details.annotations, report.annotations);
    assert.equal(parsed.dashboard.workspace.name, 'Fixations · image.png');
    report.annotations[0].label = 'changed';
    assert.notEqual(result.rows[0].details.annotations[0].label, 'changed');
});

test('viewer inspector eligibility combines project resource overrides and capability matching', async () => {
    const { createInspectorRegistry } = await import(
        '../../../app/src/viewers/inspector-registry.js'
    );
    const { resourceEnabled, setResourceOverride } = await import(
        '../../../app/src/projects/tasks.js'
    );
    const id = 'evaluation.fixation-tracks',
        registry = createInspectorRegistry([
            {
                recipeId: 'evaluations',
                declared: [id],
                definitions: [{ id, matches: (c) => c.format === 'image' }],
            },
        ]);
    const tasks = { enabled: ['objects'], custom: [], additions: {} };
    const available = (config) =>
        registry.forSource({ format: 'image' }, (id) =>
            resourceEnabled(config, 'viewer-inspector', id, false),
        );
    assert.equal(available(tasks).length, 0);
    assert.equal(available({ ...tasks, enabled: ['attention'] }).length, 1);
    assert.equal(
        available(setResourceOverride(tasks, { kind: 'viewer-inspector', id }, 'include')).length,
        1,
    );
    assert.equal(
        available(
            setResourceOverride(
                { ...tasks, enabled: ['attention'] },
                { kind: 'viewer-inspector', id },
                'exclude',
            ),
        ).length,
        0,
    );
});

test('viewer fixation jobs use the common evaluation lifecycle, including obsolete scope rejection', async () => {
    const { viewerFixationEvaluation } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/evaluation/viewer-fixations.js'
    );
    const { executeEvaluation } = await import('../../../app/src/evaluation/operation.js');
    const source = await context(),
        reference = importViewerFixations(source, 'timestamp,x,y\n100,.5,.5', 'Human');
    const input = {
        source,
        items: [...reference, point(source.hash, 'pred', 'model')],
        referenceId: reference[0].streamId,
        predictionId: 'model',
        toleranceMs: 50,
    };
    const controller = new AbortController(),
        progress = [];
    let current = true;
    const result = await executeEvaluation(viewerFixationEvaluation, input, {
        signal: controller.signal,
        isCurrent: () => current,
        progress: (done, total) => progress.push([done, total]),
    });
    assert.deepEqual(progress, [
        [0, 1],
        [1, 1],
    ]);
    assert.equal(viewerFixationEvaluation.report(result).rows[0].metrics.match, 1);
    await assert.rejects(
        executeEvaluation(viewerFixationEvaluation, input, {
            signal: controller.signal,
            isCurrent: () => current,
            progress: () => {
                current = false;
            },
        }),
        /scope changed/,
    );
    controller.abort();
    await assert.rejects(
        executeEvaluation(viewerFixationEvaluation, input, { signal: controller.signal }),
        { name: 'AbortError' },
    );
});
