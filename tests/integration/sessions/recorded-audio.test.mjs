// tests/integration/sessions/recorded-audio.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { pcmWindow } from '../../../app/src/media/recorded-audio.js';
import {
    analyzeVideo,
    compatibleAnalysis,
    createRun,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js';
import { fixationCSV } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';

const buffer = {
    sampleRate: 8000,
    length: 4000,
    numberOfChannels: 2,
    getChannelData: (c) => Float32Array.from({ length: 4000 }, (_, i) => i / 8000 + c),
};
test('PCM extraction is causal, downmixes stereo and never manufactures unavailable samples', () => {
    const a = pcmWindow(buffer, 250, 800, 8000);
    assert.equal(a.startMs, 150);
    assert.equal(a.endMs, 250);
    assert.ok(Math.abs(a.samples[0] - 0.65) < 1e-6);
    assert.ok(Math.abs(a.samples.at(-1) - (0.5 + 1999 / 8000)) < 1e-6);
    assert.equal(pcmWindow(buffer, 50, 800, 8000), null);
    assert.equal(pcmWindow(buffer, 501, 800, 8000), null);
    assert.throws(() => pcmWindow(buffer, 250, 800, 16000));
});
test('AV windows share frame timestamps, respect warm-up and survive archive/CSV export', async () => {
    const spec = {
        kind: 'saliency',
        width: 8,
        height: 8,
        clipFrames: 2,
        clipFps: 10,
        audioInput: 'pcm',
        audioRate: 8000,
        audioSamples: 1600,
    };
    const calls = [];
    const job = {
        run: createRun({ name: 'AV fixture', spec }),
        backend: () => 'fixture',
        infer: async (c, _h, a, clip) => {
            calls.push(c.time);
            assert.equal(clip.length, 512);
            assert.equal(a.length, 1600);
            assert.ok(Math.abs(a[0] - (0.5 + (c.time - 200) / 1000)) < 1e-6);
            return { fixation: { x: 0.5, y: 0.5, duration: 100 } };
        },
    };
    const frame = async (time) => ({ width: 8, height: 8, time });
    const opts = {
        clipPixels: () => new Uint8Array(256),
        readAudio: (time, s) => pcmWindow(buffer, time, s.audioSamples, s.audioRate),
    };
    const out = await analyzeVideo({ mediaStartMs: 500 }, [job], frame, 450, opts);
    assert.deepEqual(calls, [200, 300, 400]);
    assert.deepEqual(
        out.events.map((e) => [
            e.timestamp,
            e.audioStartMs,
            e.audioEndMs,
            e.clipStartMs,
            e.clipEndMs,
        ]),
        [
            [700, 500, 700, 600, 700],
            [800, 600, 800, 700, 800],
            [900, 700, 900, 800, 900],
        ],
    );
    const session = {
        ...out,
        recipe: 'lyrelabs.attention-models',
        name: 'AV',
        kind: 'video',
        createdAt: new Date().toISOString(),
        regions: [],
    };
    const restored = await unpackSession(await packSession(session));
    assert.deepEqual(restored.events, JSON.parse(JSON.stringify(out.events)));
    assert.match(fixationCSV(restored), /audioStartMs,audioEndMs/);
    assert.equal(compatibleAnalysis(spec, 'video', 'live'), false);
    assert.equal(compatibleAnalysis(spec, 'pdf', 'offline'), false);
    await assert.rejects(
        analyzeVideo({}, [job], frame, 450, { clipPixels: opts.clipPixels }),
        /audio input/,
    );
    await assert.rejects(
        analyzeVideo({}, [job], frame, 450, { ...opts, readAudio: () => null }),
        /no complete/,
    );
});
