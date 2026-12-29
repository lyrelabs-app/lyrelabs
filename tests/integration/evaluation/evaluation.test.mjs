// tests/integration/evaluation/evaluation.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    evaluateAttention,
    parseMeasuredFixations,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';

const fixture = () => ({
    name: 'Image',
    id: 'test',
    createdAt: '2026-11-14T00:00:00Z',
    kind: 'image',
    duration: 1000,
    recipe: 'lyrelabs.attention-models',
    events: [],
    regions: [],
    tracks: [
        { id: 'human', name: 'Human', kind: 'measured' },
        { id: 'model', name: 'Model', kind: 'saliency' },
    ],
    maps: [],
});
test('measured CSV accepts quoted normalized values and rejects malformed or out-of-bounds rows', () => {
    const s = fixture();
    const e = parseMeasuredFixations(
        '\uFEFFtimestamp,x,y,duration\r\n"200","0.1",0.2,50\r\n0,1,0,\r\n',
        s,
    );
    assert.deepEqual(e, [
        { x: 1, y: 0, timestamp: 0, source: 'measured' },
        { x: 0.1, y: 0.2, timestamp: 200, duration: 50, source: 'measured' },
    ]);
    for (const csv of [
        'timestamp,x,y\n0,,0',
        'timestamp,x,y\n0,2,0',
        'timestamp,x,y\n1001,0,0',
        'timestamp,x,y\n0,".2"junk,0',
        'timestamp,x,y,duration\n900,0,0,200',
        'timestamp,x,x,y\n0,0,0,0',
    ])
        assert.throws(() => parseMeasuredFixations(csv, s));
    assert.deepEqual(s.events, []);
});
test('video-relative times convert to the recorded session clock, not the capture start', () => {
    const s = { ...fixture(), kind: 'capture', mediaStartMs: 500, mediaDurationMs: 300 };
    const [e] = parseMeasuredFixations('timestamp,x,y,duration\n100,0.3,.2,50', s, {
        clock: 'media',
    });
    assert.equal(e.timestamp, 600);
    assert.throws(() => parseMeasuredFixations('timestamp,x,y\n301,0,0', s, { clock: 'media' }));
    assert.throws(() => parseMeasuredFixations('timestamp,x,y\n100,0,0', s));
});
test('PDF reference and pairing respect individual visits even when a page is revisited', () => {
    const s = {
        ...fixture(),
        kind: 'pdf',
        stimulusEvents: [
            { timeMs: 0, page: 1 },
            { timeMs: 100, page: 2 },
            { timeMs: 200, page: 1 },
        ],
    };
    assert.throws(() => parseMeasuredFixations('timestamp,x,y,page\n150,.1,.2,1', s));
    assert.throws(() => parseMeasuredFixations('timestamp,x,y,page,duration\n90,.1,.2,1,20', s));
    const [r] = parseMeasuredFixations('timestamp,x,y,page\n205,.1,.2,1', s);
    s.events = [
        { ...r, trackId: 'human' },
        { ...r, trackId: 'model', timestamp: 90 },
    ];
    assert.equal(evaluateAttention(s, 'human', 'model', 500).matchedCount, 0);
});
test('nearest-onset distance, NSS, missing samples and exclusion are explicit; archive roundtrip retains measured provenance', async () => {
    const s = fixture();
    s.maps = [
        {
            id: 'map',
            trackId: 'model',
            width: 2,
            height: 2,
            values: new Float32Array([0, 0, 0, 1]),
        },
    ];
    s.events = [
        { id: 'r1', trackId: 'human', source: 'measured', timestamp: 100, x: 1, y: 1 },
        { id: 'r2', trackId: 'human', timestamp: 900, x: 0, y: 0 },
        { id: 'p1', trackId: 'model', timestamp: 110, x: 0, y: 0, mapId: 'map' },
    ];
    const result = evaluateAttention(s, 'human', 'model', 50);
    assert.equal(result.matchedCount, 1);
    assert.equal(result.referenceCount, 2);
    assert.equal(result.matchFraction, 0.5);
    assert.equal(result.meanNormalizedDistance, 1);
    assert.equal(result.meanAbsoluteOnsetErrorMs, 10);
    assert.ok(Math.abs(result.nss - Math.sqrt(3)) < 1e-7);
    const restored = await unpackSession(await packSession(s));
    assert.deepEqual(evaluateAttention(restored, 'human', 'model', 50), result);
    assert.equal(restored.events[0].source, 'measured');
    s.maps[0].values.fill(1);
    assert.equal(evaluateAttention(s, 'human', 'model', 50).nss, null);
    s.edits = [{ fixationId: 'p1', excluded: true }];
    assert.equal(evaluateAttention(s, 'human', 'model', 50).matchedCount, 0);
});

test('offline temporal models sample exact per-model grids, warm up, and retain clip provenance', async () => {
    const { createRun, analyzeVideo, compatibleAnalysis } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js'
    );
    const spec = { kind: 'saliency', width: 8, height: 8, clipFrames: 3, clipFps: 10 };
    const reads = [],
        clips = [];
    const makeJob = (name, spec) => ({
        run: createRun({ name, spec }),
        backend: () => 'fixture',
        infer: async (c, _h, audio, clip) => {
            if (spec) {
                assert.equal(audio, null);
                clips.push([c.time, clip[0], clip[256], clip[512]]);
            }
            return { fixation: { x: 0.5, y: 0.5, duration: 100, source: 'derived' } };
        },
    });
    const jobs = [makeJob('Frame', null), makeJob('Clip', spec)];
    const staged = await analyzeVideo(
        { mediaStartMs: 500 },
        jobs,
        async (time) => {
            reads.push(time);
            return { width: 8, height: 8, time };
        },
        450,
        { clipPixels: (c) => new Uint8Array(256).fill(c.time / 100 + 1) },
    );
    assert.deepEqual(reads, [0, 100, 200, 250, 300, 400]);
    assert.deepEqual(clips, [
        [200, 1, 2, 3],
        [300, 2, 3, 4],
        [400, 3, 4, 5],
    ]);
    const temporalId = staged.tracks.find((t) => t.name === 'Clip').id;
    assert.deepEqual(
        staged.events
            .filter((e) => e.trackId === temporalId)
            .map((e) => [e.timestamp, e.clipStartMs, e.clipEndMs]),
        [
            [700, 500, 700],
            [800, 600, 800],
            [900, 700, 900],
        ],
    );
    assert.equal(compatibleAnalysis(spec, 'video', 'offline'), true);
    assert.equal(compatibleAnalysis(spec, 'video', 'live'), false);
    assert.equal(compatibleAnalysis(spec, 'pdf', 'offline'), false);
    assert.equal(compatibleAnalysis({ ...spec, audioInput: 'audio' }, 'video', 'offline'), true);
    await assert.rejects(
        analyzeVideo(
            {},
            [makeJob('Clip', spec)],
            async () => {
                throw Error('must not decode');
            },
            100,
        ),
        /shorter/,
    );
});

test('static DTW is independent of onset matching, handles unequal lengths, and never joins PDF visits', () => {
    const s = {
        ...fixture(),
        kind: 'pdf',
        stimulusEvents: [
            { timeMs: 0, page: 1 },
            { timeMs: 500, page: 2 },
        ],
    };
    const e = (trackId, t, x, y, page, duration) => ({
        trackId,
        timestamp: t,
        x,
        y,
        page,
        duration,
    });
    s.events = [
        e('human', 0, 0, 0, 1, 100),
        e('human', 200, 1, 1, 1, 100),
        e('model', 100, 0, 0, 1, 70),
        e('model', 120, 0, 0, 1, 80),
        e('model', 300, 1, 1, 1, 90),
        e('human', 600, 0.2, 0.2, 2, 100),
    ];
    const result = evaluateAttention(s, 'human', 'model', 10);
    assert.equal(result.matchedCount, 0);
    assert.equal(result.scanpath.distance, 0);
    assert.equal(result.scanpath.alignedPairs, 3);
    assert.equal(result.scanpath.matchedVisits, 1);
    assert.equal(result.scanpath.referenceVisits, 2);
    const matched = evaluateAttention(s, 'human', 'model', 100);
    assert.equal(matched.durationCount, 2);
    assert.equal(matched.meanAbsoluteDurationErrorMs, 25);
    const v = { ...s, kind: 'video', stimulusEvents: [] };
    assert.equal(evaluateAttention(v, 'human', 'model').scanpath.distance, null);
});
test('map NSS evaluates stored saliency independently of fixation timing and exclusions', () => {
    const s = fixture();
    s.maps = [
        {
            id: 'map',
            trackId: 'model',
            timeMs: 10,
            width: 2,
            height: 2,
            values: new Float32Array([0, 0, 0, 1]),
        },
    ];
    s.events = [
        { id: 'r', trackId: 'human', timestamp: 900, x: 1, y: 1 },
        { id: 'p', trackId: 'model', timestamp: 10, x: 0, y: 0, mapId: 'map' },
    ];
    s.edits = [{ fixationId: 'p', excluded: true }];
    let result = evaluateAttention(s, 'human', 'model', 10);
    assert.equal(result.matchedCount, 0);
    assert.equal(result.nss, null);
    assert.ok(Math.abs(result.mapNss - Math.sqrt(3)) < 1e-7);
    assert.equal(result.mapNssCount, 1);
    s.kind = 'video';
    result = evaluateAttention(s, 'human', 'model', 10);
    assert.equal(result.mapNss, null);
    s.maps[0].timeMs = 900;
    assert.equal(evaluateAttention(s, 'human', 'model', 10).mapNssCount, 1);
});
test('DTW normalizes endpoint distance and rejects excessive alignment work explicitly', async () => {
    const { scanpathDTW } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation.js'
    );
    assert.equal(scanpathDTW([{ x: 0, y: 0 }], [{ x: 1, y: 1 }]).cost, 1);
    const s = fixture();
    s.events = ['human', 'model'].flatMap((trackId) =>
        Array.from({ length: 1500 }, (_, i) => ({ trackId, timestamp: i / 2, x: 0, y: 0 })),
    );
    assert.match(evaluateAttention(s, 'human', 'model').scanpath.reason, /exceeds/);
});

test('evaluation presentation uses the same report exported to research data', async () => {
    const { createEvaluationReport, presentEvaluation } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation-report.js'
    );
    const input = fixture();
    input.events = [
        { trackId: 'human', timestamp: 100, x: 0.3, y: 0.5 },
        { trackId: 'model', timestamp: 110, x: 0.3, y: 0.5 },
    ];
    const report = createEvaluationReport(input, 'human', 'model', 20, '2026-11-14T00:00:00Z');
    const view = presentEvaluation(report);
    assert.equal(report.sessionId, input.id);
    assert.equal(report.reference.id, 'human');
    assert.equal(report.prediction.id, 'model');
    assert.equal(
        view.metrics.find((metric) => metric.label === 'Mean onset difference').value,
        '10 ms',
    );
    assert.equal(view.metrics.find((metric) => metric.label === 'Map NSS').value, '—');
    assert.equal(view.metrics.find((metric) => metric.label === 'Matched onsets').value, '1 / 1');
    assert.match(view.note, /20 ms tolerance/);
    assert.equal(JSON.parse(JSON.stringify(report)).matchedCount, 1);
});
