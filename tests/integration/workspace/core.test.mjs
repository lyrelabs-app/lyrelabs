// tests/integration/workspace/core.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { formatTime } from '../../../app/src/media/format-time.js';

test('formats elapsed time', () => {
    assert.equal(formatTime(61001), '01:01');
    assert.equal(formatTime(-50), '00:00');
});

import {
    chwRGB,
    contrastMap,
    nextFixation,
    normalizeMap,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/attention.js';
import {
    defaultSpec,
    OnnxProvider,
    validateSpec,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/onnx.js';

test('contrast reacts to image content; IOR changes fixation', () => {
    const rgba = new Uint8ClampedArray(32 * 20 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = (i / 4) % 32 < 11 ? 0 : 255;
        rgba[i + 3] = 255;
    }
    const r = contrastMap(rgba, 32, 20);
    assert.equal(r.map.length, 640);
    const a = nextFixation(r.map, 32, 20),
        b = nextFixation(r.map, 32, 20, [a]);
    assert.notDeepEqual([a.x, a.y], [b.x, b.y]);
    assert.equal(a.source, 'derived');
});
test('RGB CHW preprocessing and output validation', () => {
    assert.deepEqual(
        [...chwRGB(new Uint8Array([255, 10, 20, 255, 0, 30, 40, 255]), 2, 1, 1)],
        [255, 0, 10, 30, 20, 40],
    );
    assert.deepEqual([...normalizeMap([2, 4, 6], 3, 1)], [0, 0.5, 1]);
    assert.throws(() => normalizeMap([NaN], 1, 1));
    assert.throws(() => validateSpec({ ...defaultSpec, width: 0 }));
});
test('ONNX adapter tensor contracts and fallback (injected runtime)', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const ort = {
        Tensor,
        InferenceSession: {
            create: async (_bytes, { executionProviders: [ep] }) => {
                if (ep === 'webgpu') throw Error('no GPU');
                return {
                    inputNames: ['input'],
                    outputNames: ['output'],
                    run: async (feeds) => {
                        assert.deepEqual(feeds.input.dims, [1, 3, 8, 8]);
                        return { output: { dims: [1, 1, 2, 2], data: [1, 3, 2, 4] } };
                    },
                    release: async () => {},
                };
            },
        },
    };
    const p = new OnnxProvider(ort, { ...defaultSpec, width: 8, height: 8 });
    await p.load(new ArrayBuffer(0));
    assert.equal(p.backend, 'wasm');
    const r = await p.predict(new Uint8Array(8 * 8 * 4));
    assert.equal(r.map[3], 1);
    await p.dispose();
});

import { normalizeRegions, regionAt } from '../../../app/src/document/regions.js';
import { readingFixation } from '../../../app/src/recipes/packages/lyrelabs.ocr/implementation/reading.js';

test('region normalization, hit testing and reading traversal', () => {
    const rs = normalizeRegions([
        { text: 'First', x: -0.05, y: 0.1, w: 0.2, h: 0.1 },
        { text: 'Second', x: 0.4, y: 0.4, w: 0.1, h: 0.1 },
        { text: 'Outside', x: 2, y: 0, w: 0.1, h: 0.1 },
    ]);
    assert.equal(rs.length, 2);
    assert.equal(rs[0].x, 0);
    assert.equal(regionAt(rs, { x: 0.05, y: 0.15 }).text, 'First');
    const a = readingFixation(rs, []);
    const b = readingFixation(rs, [a]);
    assert.equal(b.regionId, rs[1].id);
    assert.equal(readingFixation(rs, [a, b]), null);
});

import { AudioRing, resamplePCM } from '../../../app/src/media/audio.js';

test('bounded PCM history and resampling', () => {
    const ring = new AudioRing(4);
    ring.push([1, 2, 3]);
    assert.deepEqual([...ring.latest(4)], [0, 1, 2, 3]);
    ring.push([4, 5]);
    assert.deepEqual([...ring.latest(4)], [2, 3, 4, 5]);
    assert.deepEqual([...resamplePCM(new Float32Array([0, 0.25, 0.5, 0.75]), 4, 2, 2)], [0, 0.5]);
    ring.clear();
    assert.deepEqual([...ring.latest(2)], [0, 0]);
});
test('audio-capable ONNX contract explicitly consumes waveform', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const spec = {
        ...defaultSpec,
        width: 8,
        height: 8,
        audioInput: 'pcm',
        audioRate: 16000,
        audioSamples: 128,
    };
    const ort = {
        Tensor,
        InferenceSession: {
            create: async () => ({
                inputNames: ['input', 'pcm'],
                outputNames: ['output'],
                run: async (feeds) => {
                    assert.deepEqual(feeds.pcm.dims, [1, 128]);
                    return { output: { dims: [1, 1, 2, 2], data: [0, 2, 1, 3] } };
                },
                release: async () => {},
            }),
        },
    };
    const model = new OnnxProvider(ort, spec);
    await model.load(new ArrayBuffer(0));
    await assert.rejects(model.predict(new Uint8Array(256)));
    await model.predict(new Uint8Array(256), [], new Float32Array(128));
});

import { crc32, packSession, unpackSession } from '../../../app/src/session/archive.js';

test('portable archive roundtrip and CRC validation', async () => {
    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
    const original = {
        id: 'old',
        recipe: 'lyrelabs.attention-models',
        name: 'Session',
        createdAt: '2026-11-14T00:00:00Z',
        kind: 'image',
        events: [{ x: 0.1, y: 0.2, timestamp: 0 }],
        regions: [],
        media: new Blob(['sample'], { type: 'image/png' }),
    };
    const zip = await packSession(original);
    const s = await unpackSession(zip);
    assert.equal(s.name, original.name);
    assert.notEqual(s.id, original.id);
    assert.equal(await s.media.text(), 'sample');
    assert.deepEqual(s.events, original.events);
    const data = new Uint8Array(await zip.arrayBuffer());
    data[60] ^= 0xff;
    await assert.rejects(unpackSession(new Blob([data])));
});

import {
    cropDensity,
    inputGeometry,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/geometry.js';
import { PathTraversal } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/path-traversal.js';
import { decodeScanpath } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/sequence.js';

test('letterbox mapping removes padding before choosing fixations', () => {
    const g = inputGeometry(16, 8, 8, 8, 'letterbox');
    assert.deepEqual(g, { x: 0, y: 2, w: 8, h: 4, width: 8, height: 8 });
    const map = new Float32Array(64);
    map[0] = 1;
    map[3 * 8 + 4] = 0.8;
    const cropped = cropDensity(map, 8, 8, g);
    assert.equal(cropped.height, 4);
    assert.equal(cropped.map.length, 32);
    const point = nextFixation(cropped.map, 8, 4);
    assert.equal(point.x, 4.5 / 8);
    assert.equal(point.y, 1.5 / 4);
});
test('scanpath is generated once, stepped in order, and terminates', async () => {
    let calls = 0;
    const player = new PathTraversal(),
        scanpath = decodeScanpath([0.1, 0.2, 0.3, 0.4, 0.5, 0.2], [1, 2, 3], {
            durationMs: true,
            durationScale: 1000,
        });
    const predict = async () => {
        calls++;
        return { scanpath, latency: 42 };
    };
    assert.equal((await player.next(predict)).fixation.duration, 300);
    assert.equal((await player.next(predict)).fixation.x, 0.4);
    assert.equal((await player.next(predict)).complete, true);
    assert.equal(calls, 1);
    player.reset();
    await player.next(predict);
    assert.equal(calls, 2);
    assert.throws(() => decodeScanpath([2, 0], [1, 1, 2], {}));
});
test('ONNX whole-sequence adapter uses image only, not artificial history', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const ort = {
        Tensor,
        InferenceSession: {
            create: async () => ({
                inputNames: ['input'],
                outputNames: ['output'],
                run: async (feeds) => {
                    assert.deepEqual(Object.keys(feeds), ['input']);
                    return { output: { dims: [1, 2, 2], data: [0.1, 0.2, 0.3, 0.4] } };
                },
                release: async () => {},
            }),
        },
    };
    const p = new OnnxProvider(ort, {
        ...defaultSpec,
        width: 8,
        height: 8,
        kind: 'scanpath',
        resize: 'stretch',
    });
    await p.load(new ArrayBuffer(0));
    assert.equal((await p.predict(new Uint8Array(256))).scanpath.length, 2);
});
test('masked parallel path terminates at its first PAD', () => {
    const p = decodeScanpath(
        [0.5, 0.5, 200, 1, 0.1, 0.2, 300, 1, 0.3, 0.4, 500, 0, 0.6, 0.8, 100, 1],
        [1, 4, 4],
        { sequenceMask: true, durationMs: true },
    );
    assert.equal(p.length, 2);
    assert.equal(p[1].duration, 300);
    assert.throws(() => decodeScanpath([0.5, 0.5, 100, 0.5], [1, 1, 4], { sequenceMask: true }));
});

import { FrameClip } from '../../../app/src/media/clip.js';

test('temporal frame windows are bounded, ordered, and reset on discontinuity', () => {
    const c = new FrameClip(),
        s = { width: 8, height: 8, clipFrames: 3, clipFps: 10 };
    const frame = (n) => () => new Uint8Array(256).fill(n);
    c.push(frame(1), 0, s);
    c.push(frame(9), 20, s);
    c.push(frame(2), 100, s);
    assert.equal(c.snapshot(s), null);
    c.push(frame(3), 200, s);
    assert.deepEqual([c.snapshot(s)[0], c.snapshot(s)[256], c.snapshot(s)[512]], [1, 2, 3]);
    c.push(frame(4), 300, s);
    assert.equal(c.snapshot(s)[0], 2);
    c.push(frame(8), 900, s);
    assert.equal(c.snapshot(s), null);
    c.push(frame(1), 0, s);
    assert.equal(c.frames.length, 1);
});
test('temporal ONNX preprocessing uses NCTHW, not NTCHW', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const spec = {
        ...defaultSpec,
        resize: 'stretch',
        width: 8,
        height: 8,
        clipFrames: 2,
        clipFps: 10,
    };
    const clip = new Uint8Array(512);
    for (let i = 0; i < 256; i += 4) {
        clip.set([10, 20, 30, 255], i);
        clip.set([40, 50, 60, 255], 256 + i);
    }
    const ort = {
        Tensor,
        InferenceSession: {
            create: async () => ({
                inputNames: ['input'],
                outputNames: ['output'],
                run: async (f) => {
                    assert.deepEqual(f.input.dims, [1, 3, 2, 8, 8]);
                    assert.deepEqual(
                        [0, 1, 2, 3, 4, 5].map((i) => f.input.data[i * 64]),
                        [10, 40, 20, 50, 30, 60],
                    );
                    return { output: { dims: [1, 2, 2], data: [1, 2, 3, 4] } };
                },
                release: async () => {},
            }),
        },
    };
    const p = new OnnxProvider(ort, spec);
    await p.load(new ArrayBuffer(0));
    await assert.rejects(p.predict(null), /Complete temporal clip/);
    await p.predict(null, [], null, clip);
    assert.throws(() => validateSpec({ ...spec, clipFrames: 64, clipFps: 1 }));
});

import {
    checksum,
    prepareModel,
    verifyModel,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-library.js';

test('model library validates spec, persists bytes and verifies actual SHA-256', async () => {
    const graph = new Blob(['abc']);
    const { entry, bytes } = await prepareModel(graph, defaultSpec);
    assert.equal(entry.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(entry.bytes, 3);
    assert.equal(await checksum(await verifyModel(entry)), await checksum(bytes));
    await assert.rejects(verifyModel({ ...entry, graph: new Blob(['abd']) }), /checksum mismatch/);
    await assert.rejects(verifyModel({ ...entry, graph: new Blob(['longer']) }), /size mismatch/);
    await assert.rejects(prepareModel(new Blob([]), defaultSpec));
    await assert.rejects(prepareModel(graph, { ...defaultSpec, width: 0 }));
});

import { samePageFrame, samePageGeometry } from '../../../app/src/document/live-page.js';

test('live viewport identity rejects scroll, layout, navigation and changed pixels', () => {
    const a = {
        url: 'https://example.test/',
        documentId: 'a',
        viewport: { width: 1200, height: 800, x: 0, y: 0 },
        regions: [{ text: 'word', x: 0.1 }],
        image: 'one',
    };
    assert.ok(samePageFrame(a, structuredClone(a)));
    assert.ok(samePageGeometry(a, { ...a, image: 'two' }));
    assert.ok(!samePageFrame(a, { ...a, image: 'two' }));
    for (const b of [
        { ...a, viewport: { ...a.viewport, y: 100 } },
        { ...a, regions: [{ ...a.regions[0], x: 0.2 }] },
        { ...a, documentId: 'b' },
        { ...a, url: 'https://example.test/other' },
    ])
        assert.ok(!samePageGeometry(a, b));
});

import {
    eventMediaTime,
    eventsAtTime,
    eventsForPage,
} from '../../../app/src/session/session-time.js';

test('recording replay excludes pre-recording and future points and respects time window', () => {
    const events = [{ timestamp: 90 }, { timestamp: 200 }, { timestamp: 500 }, { timestamp: 1100 }],
        session = { mediaStartMs: 100 };
    assert.equal(eventMediaTime(events[1], session), 100);
    assert.deepEqual(eventsAtTime(events, session, 400), events.slice(1, 3));
    assert.deepEqual(eventsAtTime(events, session, 400, 100), [events[2]]);
    assert.deepEqual(eventsAtTime(events, session, 50), []);
    assert.deepEqual(eventsForPage([{ page: 1 }, { page: 2 }, {}], 2), [{ page: 2 }]);
});

test('next-fixation duration uses the declared unit scale', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const ort = {
        Tensor,
        InferenceSession: {
            create: async () => ({
                inputNames: ['input', 'history'],
                outputNames: ['output'],
                run: async () => ({ output: { dims: [1, 3], data: [0.2, 0.4, 0.25] } }),
                release: async () => {},
            }),
        },
    };
    const p = new OnnxProvider(ort, {
        ...defaultSpec,
        width: 8,
        height: 8,
        resize: 'stretch',
        kind: 'next-fixation',
        historyInput: 'history',
        historyLength: 2,
        durationMs: true,
        durationScale: 1000,
    });
    await p.load(new ArrayBuffer(0));
    assert.equal((await p.predict(new Uint8Array(256))).fixation.duration, 250);
});

test('WebGPU run failure retries same feeds once on WASM and stays there', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const calls = [],
        modelBytes = new ArrayBuffer(8);
    let firstFeeds;
    const ort = {
        Tensor,
        InferenceSession: {
            create: async (bytes, { executionProviders: [ep] }) => {
                assert.equal(bytes, modelBytes);
                calls.push(`load:${ep}`);
                return {
                    inputNames: ['input'],
                    outputNames: ['output'],
                    release: async () => calls.push(`release:${ep}`),
                    run: async (feeds) => {
                        calls.push(`run:${ep}`);
                        if (ep === 'webgpu') {
                            firstFeeds = feeds;
                            throw Error('INT32 zero point');
                        }
                        if (firstFeeds) {
                            assert.equal(feeds, firstFeeds);
                            firstFeeds = null;
                        }
                        return { output: { dims: [1, 1, 2, 2], data: [0, 1, 2, 3] } };
                    },
                };
            },
        },
    };
    const provider = new OnnxProvider(ort, { ...defaultSpec, width: 8, height: 8 });
    await provider.load(modelBytes);
    assert.equal(provider.backend, 'webgpu');
    await provider.predict(new Uint8Array(256));
    assert.equal(provider.backend, 'wasm');
    assert.match(provider.fallbackReason, /zero point/);
    await provider.predict(new Uint8Array(256));
    assert.deepEqual(calls, [
        'load:webgpu',
        'run:webgpu',
        'load:wasm',
        'release:webgpu',
        'run:wasm',
        'run:wasm',
    ]);
    await provider.dispose();
});

test('WASM retry failure reports both errors instead of silently changing model', async () => {
    class Tensor {
        constructor(type, data, dims) {
            Object.assign(this, { type, data, dims });
        }
    }
    const ort = {
        Tensor,
        InferenceSession: {
            create: async (_, { executionProviders: [ep] }) => ({
                inputNames: ['input'],
                outputNames: ['output'],
                release: async () => {},
                run: async () => {
                    throw Error(`${ep} failure`);
                },
            }),
        },
    };
    const p = new OnnxProvider(ort, { ...defaultSpec, width: 8, height: 8 });
    await p.load(new ArrayBuffer(8));
    await assert.rejects(
        p.predict(new Uint8Array(256)),
        /WebGPU inference failed: webgpu failure. WASM retry failed: wasm failure/,
    );
    await p.dispose();
});

import { readFileSync } from 'node:fs';

import { preferWebGPU } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-library.js';

test('CPU is default; GPU is explicit and known incompatible INT8 bypasses it', async () => {
    const digest = 'e02e3071af18e11dbfab8b633dfc601d53662d0d2884d827ab03a8e363707d68';
    assert.equal(preferWebGPU(defaultSpec, digest, 'webgpu'), false);
    assert.equal(preferWebGPU(defaultSpec, 'other', 'auto'), false);
    assert.equal(preferWebGPU(defaultSpec, 'other', 'webgpu'), true);
    assert.equal(preferWebGPU(defaultSpec, 'other', 'wasm'), false);
    assert.equal(preferWebGPU(defaultSpec, 'other', 'webgpu', true), false);
    assert.equal(
        preferWebGPU({ ...defaultSpec, preferredBackend: 'wasm' }, 'other', 'webgpu'),
        false,
    );
    assert.throws(() => validateSpec({ ...defaultSpec, preferredBackend: 'invalid' }));
    const calls = [];
    const ort = {
        InferenceSession: {
            create: async (_, { executionProviders: [ep] }) => {
                calls.push(ep);
                return { inputNames: ['input'], outputNames: ['output'], release: async () => {} };
            },
        },
    };
    const p = new OnnxProvider(ort, defaultSpec);
    await p.load(new ArrayBuffer(8), preferWebGPU(defaultSpec, digest, 'webgpu'));
    assert.deepEqual(calls, ['wasm']);
    await p.dispose();
});
test('visible app version matches manifest and package', () => {
    const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
    const version = JSON.parse(read('../../../package.json')).version;
    assert.equal(JSON.parse(read('../../../app/manifest.json')).version, version);
    assert.equal(read('../../../src/version.ts').trim().split("'")[1], version);
    assert.match(
        read('../../../src/components/settings/SettingsPage.tsx'),
        /<span className="app-version">\s*\{uiText\('v'\)\}\s*\{APP_VERSION\}\s*<\/span>/,
    );
    assert.ok(!read('../../../src/components/app/WorkspaceHeader.tsx').includes('app-version'));
});

import { AttentionCoverage } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/navigation.js';

test('adaptive coverage measures visited model mass without selecting fixations', () => {
    const map = new Float32Array(100);
    map[11] = 0.9;
    map[88] = 0.1;
    const coverage = new AttentionCoverage({ map, width: 10, height: 10 }, 600, 900);
    const p = nextFixation(map, 10, 10);
    assert.equal(p.x, 0.15);
    assert.equal(p.y, 0.15);
    coverage.visit(p);
    assert.ok(coverage.complete());
    assert.ok(Math.abs(coverage.covered - 0.9) < 1e-6);
    coverage.visit(p);
    assert.ok(Math.abs(coverage.covered - 0.9) < 1e-6);
    const q = nextFixation(map, 10, 10, [p]);
    assert.equal(q.x, 0.85);
    assert.equal(q.y, 0.85);
    coverage.visit(q);
    assert.equal(coverage.covered, 1);
});
test('zero density does not manufacture a completion decision; diffuse map requires more coverage', () => {
    const blank = new AttentionCoverage(
        { map: new Float32Array(100), width: 10, height: 10 },
        100,
        100,
    );
    assert.equal(blank.covered, null);
    assert.ok(!blank.complete());
    const diffuse = new AttentionCoverage(
        { map: new Float32Array(100).fill(1), width: 10, height: 10 },
        100,
        100,
    );
    diffuse.visit({ x: 0.5, y: 0.5 });
    assert.ok(!diffuse.complete());
});

import { regionZoom } from '../../../app/src/document/layout-geometry.js';
import {
    attentionChunks,
    attentionRegionAt,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/navigation.js';

test('attention-derived chunks separate distinct peaks and preserve intersecting text spans', () => {
    const map = new Float32Array(24 * 24);
    for (let y = 2; y < 5; y++) for (let x = 2; x < 5; x++) map[y * 24 + x] = 1;
    for (let y = 18; y < 21; y++) for (let x = 17; x < 20; x++) map[y * 24 + x] = 0.65;
    const c = new AttentionCoverage({ map, width: 24, height: 24 }, 600, 900);
    const chunks = attentionChunks(c, [{ text: 'A heading', x: 0.01, y: 0.1, w: 0.32, h: 0.06 }]);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].label, 'A heading');
    assert.ok(chunks[0].x <= 0.01 && chunks[0].x + chunks[0].w >= 0.33 - 1e-9);
    assert.equal(attentionRegionAt(chunks, { x: 0.15, y: 0.15 }).id, chunks[0].id);
    assert.equal(attentionRegionAt(chunks, { x: 0.8, y: 0.8 }).id, chunks[1].id);
    assert.equal(attentionRegionAt(chunks, { x: 0.5, y: 0.5 }), null);
    assert.ok(regionZoom(chunks[1], 600, 900, 360, 225) > 1);
    assert.ok(regionZoom(chunks[1], 600, 900, 360, 225) <= 4);
    assert.deepEqual(
        attentionChunks(
            new AttentionCoverage(
                { map: new Float32Array(24 * 24).fill(1), width: 24, height: 24 },
                600,
                900,
            ),
        ),
        [],
    );
});

test('uniform non-divisible input grid does not create artificial region boundaries', () => {
    const c = new AttentionCoverage(
        { map: new Float32Array(320 * 240).fill(1), width: 320, height: 240 },
        600,
        900,
    );
    assert.deepEqual(attentionChunks(c), []);
});

test('regions annotate only; global saliency permits distant jumps and revisits', () => {
    const map = new Float32Array(100);
    map[11] = 1;
    map[12] = 0.95;
    map[88] = 0.85;
    const c = new AttentionCoverage({ map, width: 10, height: 10 }, 600, 900),
        chunks = attentionChunks(c);
    const a = nextFixation(map, 10, 10);
    c.visit(a);
    const b = nextFixation(map, 10, 10, [a]);
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > 0.8);
    assert.notEqual(attentionRegionAt(chunks, a).id, attentionRegionAt(chunks, b).id);
    const single = new Float32Array(100);
    single[11] = 1;
    assert.equal(nextFixation(single, 10, 10, [a]).x, a.x);
    const broad = { x: 0, y: 0, w: 1, h: 1 },
        nested = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 };
    assert.equal(attentionRegionAt([broad, nested], a), nested);
    assert.equal(attentionRegionAt([{ x: 0, y: 0, w: Infinity, h: 1 }], a), null);
});

test('stimulus page timeline works without attention and handles revisits', async () => {
    const { appendVisit, visitAtTime, stimulusVisits, sessionDuration } = await import(
        '../../../app/src/session/session-time.js'
    );
    const s = { kind: 'pdf', events: [], stimulusEvents: [] };
    appendVisit(s, 1, 0);
    appendVisit(s, 2, 350);
    appendVisit(s, 2, 400);
    appendVisit(s, 1, 600);
    assert.equal(visitAtTime(stimulusVisits(s), 349).page, 1);
    assert.equal(visitAtTime(stimulusVisits(s), 350).page, 2);
    assert.equal(visitAtTime(stimulusVisits(s), 600).page, 1);
    assert.equal(sessionDuration(s), 600);
    const legacy = {
        kind: 'pdf',
        events: [
            { page: 1, timestamp: 23 },
            { page: 3, timestamp: 90 },
        ],
    };
    assert.equal(visitAtTime(stimulusVisits(legacy), 90), null);
});

test('analysis tracks isolate histories and archive numeric maps losslessly', async () => {
    const { trackFor, trackEvents, recordMap, mapForEvent } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/tracks.js'
    );
    const s = {
        id: 'old',
        recipe: 'lyrelabs.attention-models',
        name: 'Multiple models',
        createdAt: '2026-11-14T00:00:00Z',
        kind: 'pdf',
        events: [],
        regions: [],
        stimulusEvents: [
            { timeMs: 0, page: 1 },
            { timeMs: 200, page: 2 },
        ],
        media: new Blob(['pdf'], { type: 'application/pdf' }),
    };
    const a = trackFor(s, { name: 'Model A', kind: 'saliency' }),
        b = trackFor(s, { name: 'Model B', kind: 'scanpath' });
    assert.equal(trackFor(s, { name: 'Model A', kind: 'saliency' }).id, a.id);
    const map = { map: Float32Array.of(0.1, 0.2, 0.3, 0.4), width: 2, height: 2 };
    const mapId = recordMap(s, a.id, map, { timeMs: 0, page: 1 });
    assert.equal(recordMap(s, a.id, map, { timeMs: 40, page: 1 }), mapId);
    s.events.push(
        { x: 0.2, y: 0.1, timestamp: 0, page: 1, trackId: a.id, mapId },
        { x: 0.8, y: 0.6, timestamp: 20, page: 1, trackId: b.id },
    );
    assert.equal(trackEvents(s, b.id).length, 1);
    assert.equal(mapForEvent(s, s.events[1]), null);
    const restored = await unpackSession(await packSession(s));
    assert.deepEqual(restored.maps[0].values, map.map);
    assert.deepEqual(restored.stimulusEvents, s.stimulusEvents);
    assert.deepEqual(restored.tracks, s.tracks);
    assert.deepEqual(mapForEvent(restored, restored.events[0]).map, map.map);
});

test('offline analysis follows recorded page visits, not inferred navigation, with independent histories', async () => {
    const { createRun, analyzeStatic, analyzeVideo, compatibleAnalysis } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js'
    );
    const session = {
        kind: 'pdf',
        duration: 1000,
        events: [],
        stimulusEvents: [
            { page: 1, timeMs: 0 },
            { page: 3, timeMs: 500 },
        ],
    };
    const visits = [],
        calls = [];
    const jobs = ['A', 'B'].map((name) => ({
        run: createRun({ name, spec: { kind: 'next-fixation' } }),
        backend: () => 'fixture',
        infer: async (c, h) => {
            calls.push([name, c.page, h.length]);
            return { fixation: { x: name === 'A' ? 0.2 : 0.8, y: 0.5, duration: 250 } };
        },
    }));
    const staged = await analyzeStatic(session, jobs, async (page) => {
        visits.push(page);
        return { width: 10, height: 10, page };
    });
    assert.deepEqual(visits, [1, 3]);
    assert.equal(staged.tracks.length, 2);
    assert.equal(staged.events.length, 8);
    assert.equal(session.events.length, 0);
    for (const t of staged.tracks)
        assert.deepEqual(
            staged.events.filter((e) => e.trackId === t.id).map((e) => e.timestamp),
            [0, 250, 500, 750],
        );
    assert.equal(calls.filter((c) => c[2] === 0).length, 4);
    const video = await analyzeVideo(
        { mediaStartMs: 200 },
        jobs,
        async () => ({ width: 10, height: 10 }),
        500,
    );
    assert.equal(video.events.length, 4);
    assert.ok(video.events.every((e) => e.timestamp === 200 || e.timestamp === 450));
    assert.equal(compatibleAnalysis({ audioInput: 'audio' }, 'video'), false);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        analyzeStatic(
            session,
            jobs,
            async () => {
                throw Error('must not render');
            },
            { signal: controller.signal },
        ),
        { name: 'AbortError' },
    );
});

test('review edits preserve raw predictions and timeline tracks share the media clock', async () => {
    const { ensureEventIds, editFixation, includedEvents, reviewClock, reviewLanes, fixationCSV } =
        await import(
            '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review.js'
        );
    const s = ensureEventIds({
        kind: 'capture',
        mediaStartMs: 500,
        events: [{ id: 'a', trackId: 't', timestamp: 600, x: 0.3, y: 0.4, duration: 250 }],
        tracks: [{ id: 't', name: 'A' }],
    });
    const raw = structuredClone(s.events);
    editFixation(s, 'a', { excluded: true, note: 'Check, "again"' });
    assert.deepEqual(s.events, raw);
    assert.equal(includedEvents(s, s.events).length, 0);
    const clock = reviewClock(s, 1000);
    assert.equal(clock.time(s.events[0]), 100);
    assert.equal(reviewLanes(s, clock)[1].segments[0].start, 100);
    assert.match(fixationCSV(s), /"true","Check, ""again"""/);
    editFixation(s, 'a', { excluded: false });
    assert.deepEqual(includedEvents(s, s.events), raw);
});

test('live observers are independently bounded and never queue stale observations', async () => {
    const { createRun, LiveObservers } = await import(
        '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js'
    );
    const completions = [],
        snapshots = [];
    let release;
    const a = {
        run: createRun({ name: 'slow', spec: { kind: 'next-fixation' } }),
        infer: () =>
            new Promise((r) => {
                release = r;
            }),
        backend: () => 'test',
    };
    const b = {
        run: createRun({ name: 'fast', spec: { kind: 'next-fixation' } }),
        infer: async (_c) => ({ fixation: { x: 0.2, y: 0.5, duration: 100, source: 'predicted' } }),
        backend: () => 'test',
    };
    const live = new LiveObservers([a, b], (job, pred) =>
        completions.push([job.run.descriptor.name, pred.point.timestamp, pred.point.page]),
    );
    const offer = (frameId, time, page) =>
        live.offer({ scope: page, time, page, dynamic: true, frameId }, () => {
            snapshots.push(frameId);
            return { width: 10, height: 10 };
        });
    offer(1, 0, 1);
    await new Promise((r) => setTimeout(r, 0));
    offer(2, 200, 2);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(completions, [
        ['fast', 0, 1],
        ['fast', 200, 2],
    ]);
    assert.equal(live.skipped, 1);
    assert.deepEqual(snapshots, [1, 2]);
    release({ fixation: { x: 0.3, y: 0.6, duration: 100, source: 'predicted' } });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(completions.at(-1), ['slow', 0, 1]);
    offer(3, 400, 2);
    live.stop();
    release({ fixation: { x: 0.3, y: 0.6 } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(completions.length, 3);
});

import { comparisonEvents } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review.js';

test('comparison tracks use one clock, exclude future, other pages and edited fixations', () => {
    const session = {
        mediaStartMs: 100,
        events: [
            { id: 'a', trackId: 'A', timestamp: 110, page: 1 },
            { id: 'b', trackId: 'B', timestamp: 120, page: 1 },
            { id: 'c', trackId: 'A', timestamp: 140, page: 2 },
            { id: 'd', trackId: 'A', timestamp: 160, page: 1 },
            { id: 'e', trackId: 'A', timestamp: 500, page: 1 },
        ],
        edits: [{ fixationId: 'd', excluded: true }],
    };
    assert.deepEqual(
        comparisonEvents(session, { trackId: 'A', timeMs: 200, page: 1 }).map((e) => e.id),
        ['a'],
    );
    assert.deepEqual(
        comparisonEvents(session, { trackId: 'B', video: true, timeMs: 20 }).map((e) => e.id),
        ['b'],
    );
    assert.deepEqual(
        comparisonEvents(session, { trackId: 'A', video: true, timeMs: 20, windowMs: 5 }),
        [],
    );
});

test('video comparisons retain preceding fixations across slow predictions, never future events', () => {
    const session = {
        mediaStartMs: 100,
        events: [
            { id: 'first', trackId: 'A', timestamp: 100 },
            { id: 'second', trackId: 'A', timestamp: 3500 },
            { id: 'future', trackId: 'A', timestamp: 8000 },
            { id: 'other', trackId: 'B', timestamp: 100 },
        ],
    };
    assert.deepEqual(
        comparisonEvents(session, { trackId: 'A', timeMs: 4000, video: true }).map(
            (event) => event.id,
        ),
        ['first', 'second'],
    );
});
