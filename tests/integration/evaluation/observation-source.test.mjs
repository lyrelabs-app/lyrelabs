// tests/integration/evaluation/observation-source.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { alignedInputs } from '../../../app/src/evaluation/aligned-run.js';
import { genericMetrics } from '../../../app/src/evaluation/generic.js';
import {
    datasetSources,
    matchesAsset,
    sessionSource,
    sourceAvailable,
} from '../../../app/src/evaluation/observation-source.js';
import { inspectMetric } from '../../../app/src/evaluation/overview.js';
import {
    createEvaluationReport,
    fixationResult,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation-report.js';
import { sameSession } from '../../../app/src/session/identity.js';

const asset = { datasetId: 'data', recordId: 'Trial 1', assetIndex: 2, hash: 'a'.repeat(64) };
function sample(dataset = asset) {
    return { dataset, id: dataset.recordId, hash: dataset.hash, name: 'sample.png' };
}
const report = (...samples) => ({ details: { provenance: { samples } } });

test('dataset input links require matching provenance and disambiguate asset positions', () => {
    const next = { ...asset, assetIndex: 3 };
    const rows = [report(sample(), sample(next)), report(sample(), sample(next))];
    const sources = datasetSources(rows);
    assert.deepEqual(
        sources.map((s) => s.asset),
        [asset, next],
    );
    assert.ok(matchesAsset(sources[0].asset, asset));
    for (const other of [
        undefined,
        next,
        { ...asset, datasetId: 'other' },
        { ...asset, recordId: 'Trial 2' },
        { ...asset, hash: 'b'.repeat(64) },
    ])
        assert.equal(matchesAsset(sources[0].asset, other), false);
    assert.deepEqual(
        datasetSources([...rows, report(sample({ ...asset, hash: 'b'.repeat(64) }))]),
        [sources[1]],
    );
    assert.deepEqual(
        datasetSources([
            {},
            { details: null },
            report(
                null,
                {},
                { name: 'sample.png' },
                { ...sample(), id: 'Other' },
                { ...sample(), hash: 'c'.repeat(64) },
                sample({ ...asset, assetIndex: -1 }),
                sample({ ...asset, datasetId: '../other' }),
                sample({ ...asset, hash: '' }),
            ),
        ]),
        [],
    );
});

test('source links require the relevant enabled workspace pages and project resource', () => {
    const [input] = datasetSources([report(sample())]);
    const session = { type: 'session' };
    const enabled = (kind, id) => kind === 'dataset' && id === asset.datasetId;
    assert.ok(sourceAvailable(input, ['explore', 'datasets'], enabled));
    assert.equal(
        sourceAvailable(input, ['explore', 'datasets'], () => false),
        false,
    );
    assert.equal(sourceAvailable(input, ['explore', 'sessions'], enabled), false);
    assert.equal(sourceAvailable(input, ['datasets'], enabled), false);
    assert.ok(sourceAvailable(session, ['explore', 'sessions'], enabled));
    assert.equal(sourceAvailable(session, ['sessions'], enabled), false);
    assert.equal(sourceAvailable(session, ['explore', 'datasets'], enabled), false);
});

test('session observations preserve identity and suppress viewer drafts, missing and ambiguous origins', () => {
    const original = { id: 's', kind: 'image', createdAt: '2026-01-01T00:00:00Z' };
    const session = {
        ...original,
        name: 'Picture',
        duration: 1000,
        tracks: [
            { id: 'a', kind: 'measured', name: 'Actual' },
            { id: 'b', kind: 'saliency', name: 'Predicted' },
        ],
        maps: [],
        events: [
            { trackId: 'a', timestamp: 100, x: 0, y: 0 },
            { trackId: 'b', timestamp: 100, x: 0.1, y: 0 },
        ],
    };
    const result = createEvaluationReport(session, 'a', 'b', 20);
    const [row] = fixationResult(result, session).rows;
    const source = sessionSource([row]);
    assert.deepEqual(source, { type: 'session', session: original });
    assert.ok(sameSession(source.session, { ...original, name: 'Renamed' }));
    const changed = { ...original, createdAt: '2026-02-01T00:00:00Z' };
    assert.equal(sameSession(source.session, changed), false);
    for (const details of [
        undefined,
        { sessionId: 's' },
        { ...row.details, basis: 'viewer-draft' },
        { ...row.details, sessionId: 'other' },
        { ...row.details, sessionOrigin: changed },
    ])
        assert.equal(sessionSource([row, { ...row, details }]), undefined);
    const other = { ...row, sample: 'different', group: 't' };
    const rows = [{ ...row, group: 't' }, other];
    const grouped = inspectMetric(rows, 'match', 'sample').records;
    assert.equal(grouped.length, 1);
    assert.deepEqual(grouped[0].observations, rows);
    assert.equal(sessionSource(grouped[0].observations), undefined);
    const repeated = inspectMetric([row, row], 'match', 'comparison').records;
    assert.equal(repeated.length, 2);
    for (const r of repeated) assert.deepEqual(r.observations, [row]);
});

test('aligned inspections reuse the protocol and revision checks, including for zero values', () => {
    const aligned = { truth: [0, 2], prediction: [1, 0] };
    const details = { metric: 'numeric', metricVersion: genericMetrics.numeric.version, aligned };
    assert.equal(alignedInputs({ details }, 'numeric'), aligned);
    assert.equal(alignedInputs({ details }, 'classification'), undefined);
    assert.equal(
        alignedInputs({ details: { ...details, metricVersion: 0 } }, 'numeric'),
        undefined,
    );
    assert.equal(
        alignedInputs(
            { details: { ...details, aligned: { ...aligned, prediction: [0] } } },
            'numeric',
        ),
        undefined,
    );
    assert.equal(alignedInputs({}, 'numeric'), undefined);
});
