// tests/integration/workspace/lifecycle.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { StimulusLifecycle } from '../../../app/src/media/stimulus-lifecycle.js';
import { ModelRuntime } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/providers/model-runtime.js';
import {
    clearSessionPredictions,
    createSession,
    forkAnalysis,
    restoreSession,
    snapshotSession,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import { ProviderFieldsStore } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/model-options.js';
import { ProviderControlStore } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/provider-control-state.js';
import { ReviewPlayer } from '../../../app/src/session/review-player.js';

const blob = new Blob(['document'], { type: 'application/pdf' });
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
};
test('stimulus lifecycle disposes old documents and failed document renders', async () => {
    const closed = [];
    let count = 0;
    const media = { stop: async () => {}, open: async () => true };
    const owner = new StimulusLifecycle(media, {}, async () => {
        const id = ++count;
        return {
            page: 1,
            count: 1,
            render: async () => {
                if (id === 2) {
                    throw Error('render');
                }
                return [];
            },
            dispose: async () => {
                closed.push(id);
            },
        };
    });
    assert.equal((await owner.open(blob)).kind, 'pdf');
    await assert.rejects(owner.open(blob), /render/);
    assert.deepEqual(closed, [1, 2]);
    assert.equal(owner.document, null);
    await owner.open(blob);
    assert.equal((await owner.open(new Blob(['image'], { type: 'image/png' }))).kind, 'media');
    assert.deepEqual(closed, [1, 2, 3]);
});
test('stimulus transitions reject overlapping opens and unlock after failure', async () => {
    const owner = new StimulusLifecycle({}, {}, () => {});
    const gate = deferred();
    const first = owner.transition(() => gate.promise);
    await assert.rejects(
        owner.transition(async () => true),
        /opening/,
    );
    gate.resolve();
    await first;
    await assert.rejects(
        owner.transition(async () => {
            throw Error('failed');
        }),
        /failed/,
    );
    assert.equal(await owner.transition(async () => 42), 42);
});
test('review seeks restore physical pages independent of prediction data', async () => {
    const session = {
        kind: 'pdf',
        duration: 200,
        events: [],
        stimulusEvents: [
            { page: 1, timeMs: 0 },
            { page: 2, timeMs: 100 },
        ],
    };
    let page = 1,
        now = 0;
    const positions = [];
    const player = new ReviewPlayer(
        {
            source: () => ({ session, page, blocked: false }),
            renderPage: async (n) => {
                page = n;
            },
            positionChanged: (t) => positions.push(t),
            playingChanged: () => {},
        },
        () => now,
    );
    await player.seek(200);
    assert.equal(page, 2);
    await player.play();
    assert.equal(page, 1);
    now = 200;
    await player.tick();
    assert.equal(page, 2);
    assert.equal(player.playing, false);
    assert.deepEqual(positions, [200, 0, 200]);
});
test('pausing during an awaited page render does not restart playback', async () => {
    const session = {
        kind: 'pdf',
        duration: 200,
        events: [],
        stimulusEvents: [
            { page: 1, timeMs: 0 },
            { page: 2, timeMs: 100 },
        ],
    };
    const gate = deferred();
    let page = 2;
    const player = new ReviewPlayer({
        source: () => ({ session, page, blocked: false }),
        renderPage: async (n) => {
            await gate.promise;
            page = n;
        },
        positionChanged: () => {},
        playingChanged: () => {},
    });
    player.time = 200;
    const play = player.play();
    player.pause();
    gate.resolve();
    await play;
    assert.equal(player.playing, false);
});
test('model runtime preserves independent visual and layout roles and cleans up failed candidates', async () => {
    const engines = [];
    const createEngine = () => {
        const engine = {
            spec: null,
            backend: 'wasm',
            disposed: false,
            async load(_bytes, spec) {
                if (spec.name === 'bad') {
                    throw Error('invalid');
                }
                this.spec = spec;
            },
            async baseline() {
                this.spec = null;
            },
            dispose() {
                this.disposed = true;
            },
        };
        engines.push(engine);
        return engine;
    };
    const runtime = new ModelRuntime(createEngine, createEngine);
    const entry = (id, kind, name = id) => ({ id, sha256: id, spec: { kind, name } });
    await runtime.activate(new ArrayBuffer(1), entry('visual', 'saliency'), 'wasm', true);
    await runtime.activate(new ArrayBuffer(1), entry('layout', 'layout'), 'wasm', true);
    await assert.rejects(
        runtime.activate(new ArrayBuffer(1), entry('bad', 'layout'), 'wasm', true),
        /invalid/,
    );
    assert.equal(runtime.selectedKey(false), 'visual');
    assert.equal(runtime.browserLayout.id, 'layout');
    assert.equal(engines[2].disposed, true);
    await runtime.baseline();
    assert.equal(runtime.selectedKey(false), 'baseline');
    assert.equal(runtime.removeLayout('layout'), true);
    runtime.dispose();
    assert.ok(engines.every((engine) => engine.disposed));
});
test('session snapshots, restoration and fresh analysis preserve saved predictions', () => {
    const active = createSession('test', 'pdf');
    active.events.push({ x: 0.5, y: 0.5, timestamp: 150, duration: 50, page: 1 });
    const saved = snapshotSession(active, 100, {
        objective: '',
        media: blob,
        availableRegions: [],
    });
    assert.equal(saved.duration, 200);
    const restored = restoreSession(saved);
    const fresh = forkAnalysis(restored, 'pdf', 2);
    clearSessionPredictions(fresh);
    assert.equal(saved.events.length, 1);
    assert.equal(restored.events.length, 1);
    assert.equal(fresh.events.length, 0);
    assert.deepEqual(fresh.stimulusEvents, [{ page: 2, timeMs: 0 }]);
    assert.notEqual(fresh.id, saved.id);
});
test('provider controls reject unknown fields and notify only active subscribers', () => {
    const fields = new ProviderFieldsStore();
    const received = [];
    const unsubscribe = fields.subscribe('primary', (state) => received.push(state));
    fields.publish('primary', null, {}, () => {});
    assert.equal(received.length, 1);
    assert.throws(() => fields.commit('primary', 'unknown', 1), /Unknown/);
    unsubscribe();
    fields.error('primary', 'invalid configuration');
    assert.equal(received.length, 1);
    assert.equal(fields.snapshot('primary').error, 'invalid configuration');
});
test('provider mode and layout capabilities derive choices and safely fall back on disconnect', () => {
    const store = new ProviderControlStore();
    store.capabilities(
        { task: 'text', audioInput: 'pcm' },
        { name: 'Reader' },
        { name: 'Layout' },
        undefined,
        true,
    );
    assert.equal(store.snapshot.modes.find((option) => option.value === 'av').disabled, false);
    assert.equal(
        store.snapshot.modes.find((option) => option.value === 'learned-reading').label,
        'Reading (Reader)',
    );
    store.update({ mode: 'learned-reading', regionSource: 'layout' });
    store.capabilities(null, null, null, undefined, false);
    assert.equal(store.snapshot.mode, 'reading');
    assert.equal(store.snapshot.regionSource, 'saliency');
    assert.equal(store.snapshot.remoteAvailable, false);
});

test('PDF filters keep identity channels and do not change the source transfer functions', async () => {
    const { PdfSource } = await import('../../../app/src/document/pdf-source.js');
    const filterFactory = {
        addFilter(maps) {
            assert.equal(this, filterFactory);
            return maps;
        },
    };
    const source = new PdfSource({}, { filterFactory });
    const inverted = Uint8Array.from({ length: 256 }, (_, i) => 255 - i);
    const maps = Object.freeze([null, inverted, null, null]);
    const result = source.doc.filterFactory.addFilter(maps);
    assert.equal(result[1], inverted);
    for (const i of [0, 2, 3])
        assert.deepEqual(
            result[i],
            Uint8Array.from({ length: 256 }, (_, v) => v),
        );
    assert.equal(filterFactory.addFilter(null), null);
    const single = [inverted];
    assert.equal(filterFactory.addFilter(single), single);
});

test('PDF display-list revisions repaint moved, deleted and recoloured paths and reject unknown operations', async () => {
    const { pageMarks, changedRegions } = await import('../../../app/src/document/pdf-damage.js');
    const { OPS: ops, Util } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    let font = {
        fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        bbox: [-200, -180, 1100, 950],
        data: new Uint8Array([1, 2, 3]),
    };
    const list = async (...records) =>
        pageMarks(
            {
                commonObjs: { get: (_id, ready) => ready(font) },
                async getOperatorList() {
                    return {
                        fnArray: records.map(([id]) => id),
                        argsArray: records.map(([, args]) => args),
                    };
                },
            },
            ops,
            Util.transform,
            [1, 0, 0, 1, 0, 0],
        );
    const box = (x, colour) => [
        [ops.setFillRGBColor, colour],
        [ops.constructPath, [[ops.rectangle], [x, 20, 10, 10], [x, 20, x + 10, 30]]],
        [ops.fill, null],
    ];
    const red = [255, 0, 0],
        blue = [0, 0, 255];
    const left = await list(...box(10, red)),
        right = await list(...box(120, red));
    const diff = (a, b) => changedRegions(a, b, 160, 100);
    assert.deepEqual(diff(left, await list(...box(10, red))), []);
    assert.deepEqual(diff(left, right), [
        [8, 18, 14, 14],
        [118, 18, 14, 14],
    ]);
    assert.deepEqual(diff(left, await list(...box(10, blue))), [[8, 18, 14, 14]]);
    assert.deepEqual(diff(left, await list()), [[8, 18, 14, 14]]);
    assert.deepEqual(
        diff(
            await list(...box(10, red), ...box(10, blue)),
            await list(...box(10, blue), ...box(10, red)),
        ),
        [[8, 18, 14, 14]],
    );
    assert.equal(await list([ops.beginMarkedContentProps, ['OC', 42]]), undefined);
    assert.equal(await list([ops.clip, null]), undefined);
    assert.equal(await list([999, null]), undefined);
    assert.equal(await list([ops.setGState, [[['SMask', true]]]]), undefined);
    const stroked = await list([ops.setLineWidth, [4]], [ops.setMiterLimit, [2]], box(10, red)[1], [
        ops.stroke,
        null,
    ]);
    assert.deepEqual(stroked[0].bounds, [4, 14, 26, 36]);
    const text = () =>
        list(
            [ops.transform, [1, 0, 0, -1, 0, 200]],
            [ops.beginText, null],
            [ops.setFont, ['F1', 10]],
            [ops.setTextMatrix, [0, 1, -1, 0, 100, 100]],
            [ops.setHScale, [-50]],
            [ops.showText, [[{ width: 400, fontChar: 'A', isInFont: true }]]],
            [ops.endText, null],
        );
    const rotated = await text();
    assert.deepEqual(rotated[0].bounds, [88, 97, 104, 108]);
    font = { ...font, data: new Uint8Array([4, 5, 6]) };
    assert.notEqual(rotated[0].key, (await text())[0].key);
    const shifted = await list([ops.transform, [1, 0, 0, 1, 15, 30]], box(10, blue)[1], [
        ops.fill,
        null,
    ]);
    assert.deepEqual(shifted[0].bounds, [23, 48, 37, 62]);
    font.fontMatrix = [0.001, 0.001, 0, 0.001, 0, 0];
    assert.equal(await text(), undefined);
    const image = (data) => list([ops.paintInlineImageXObject, [{ width: 1, height: 1, data }]]);
    const bytes = await image(new Uint8Array(red));
    assert.deepEqual(diff(bytes, await image(new Uint8Array(red))), []);
    assert.deepEqual(diff(bytes, await image(new Uint8Array(blue))), [[0, 0, 3, 3]]);
    const opaque = await image(undefined);
    assert.deepEqual(diff(opaque, await image(undefined)), [[0, 0, 3, 3]]);

    const form = (alpha) =>
        list(
            [ops.beginGroup, [{ bbox: [0, 0, 120, 80] }]],
            [
                ops.paintFormXObjectBegin,
                [
                    [2, 0, 0, 1, 10, 10],
                    [0, 0, 100, 50],
                ],
            ],
            box(10, blue)[1],
            [ops.eoClip, null],
            [ops.endPath, null],
            [
                ops.setGState,
                [
                    [
                        ['ca', alpha],
                        ['BM', 'multiply'],
                    ],
                ],
            ],
            [ops.constructPath, [[ops.rectangle], [0, 0, 200, 100]]],
            [ops.fillStroke, null],
            [ops.paintFormXObjectEnd, null],
            [ops.endGroup, null],
        );
    assert.deepEqual(diff(await form(0.7), await form(0.7)), []);
    assert.deepEqual(diff(await form(0.7), await form(0.4)), [[28, 28, 24, 14]]);
    const curve = await list(
        [
            ops.constructPath,
            [
                [ops.moveTo, ops.curveTo],
                [10, 20, 30, 80, 45, 90, 50, 35],
                [10, 20, 50, 35],
            ],
        ],
        [ops.fill, null],
    );
    assert.deepEqual(curve[0].bounds, [8, 18, 52, 92]);
    assert.equal(await list([ops.shadingFill, ['pattern']]), undefined);
    const shaded = () =>
        list(
            box(10, red)[1],
            [ops.clip, null],
            [ops.endPath, null],
            [ops.shadingFill, ['pattern']],
        );
    assert.deepEqual(diff(await shaded(), await shaded()), [[8, 18, 14, 14]]);
    const masked = () =>
        list(
            [ops.beginGroup, [{ bbox: [0, 0, 20, 20], smask: {} }]],
            ...box(100, red),
            [ops.endGroup, null],
            [ops.setGState, [[['SMask', true]]]],
            ...box(10, red),
            [ops.setGState, [[['SMask', false]]]],
            ...box(120, blue),
        );
    assert.deepEqual(diff(await masked(), await masked()), [[8, 18, 14, 14]]);
    const optional = () =>
        list(
            [ops.beginMarkedContentProps, ['OC', { id: 'A' }]],
            ...box(10, blue),
            [ops.endMarkedContent, null],
            ...box(120, red),
        );
    assert.deepEqual(diff(await optional(), await optional()), [[8, 18, 14, 14]]);
    const widget = (x) =>
        list([ops.beginAnnotation, ['button', [x, 20, x + 10, 30]]], ...box(0, blue), [
            ops.endAnnotation,
            null,
        ]);
    assert.deepEqual(diff(await widget(10), await widget(120)), [
        [8, 18, 14, 14],
        [118, 18, 14, 14],
    ]);
    const repeatedMask = () =>
        list([ops.paintImageMaskXObjectRepeat, [{}, 10, 0, 0, 10, [10, 20, 120, 20]]]);
    assert.deepEqual(diff(await repeatedMask(), await repeatedMask()), [
        [8, 18, 14, 14],
        [118, 18, 14, 14],
    ]);
});

test('bottom-corner PDF graphics keep offscreen allocation within one page and clip the untouched gap', async () => {
    const { replayTiles } = await import('../../../app/src/document/pdf-damage.js');
    const top = [8, 8, 24, 24];
    const bottom = [960, 960, 40, 40];
    const paths = [{ bounds: [961, 961, 998, 998], extendClip: true }];
    const plan = replayTiles([top, bottom], paths, 1000, 1000);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].width * plan[0].height, 1000 * 1000);
    assert.deepEqual(plan[0].clips, [bottom, top]);
    assert.deepEqual(plan[0].regions, [bottom, top]);
    // An unrelated graphic does not anchor a text-only revision.
    const [tile] = replayTiles([top], paths, 1000, 1000);
    assert.deepEqual([tile.x, tile.y, tile.width, tile.height], top);
    assert.equal(tile.clips, undefined);
});

test('fractional-scale PDF tiles publish together, keep widget appearances on cancellation and skip unchanged revisions', async () => {
    const { PdfSource } = await import('../../../app/src/document/pdf-source.js');
    const { OPS, Util, AnnotationMode } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const prior = globalThis.document;
    const copies = [];
    const target = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: (...args) => copies.push(args) }),
    };
    const paints = [];
    const layers = { canvases: new Map() };
    const delayed = Promise.withResolvers();
    const entered = deferred();
    let colour = 'red',
        pause = false;
    const sheet = {
        getViewport: ({ scale }) => ({
            width: 1500 * scale,
            height: 1200 * scale,
            transform: [scale, 0, 0, scale, 0, 0],
        }),
        getOperatorList: async () => {
            const records = [];
            for (const y of [100, 500, 900]) {
                records.push([
                    OPS.setFillRGBColor,
                    y === 500 || colour === 'red' ? [255, 0, 0] : [0, 0, 255],
                ]);
                records.push([
                    OPS.constructPath,
                    [[OPS.rectangle], [50, y, 20, 30], [50, y, 70, y + 30]],
                ]);
                records.push([OPS.fill, null]);
            }
            return {
                fnArray: records.map(([id]) => id),
                argsArray: records.map(([, args]) => args),
            };
        },
        render: ({ canvasContext: { canvas }, transform, annotationCanvasMap, annotationMode }) => {
            paints.push([canvas.width, canvas.height, transform, annotationMode]);
            annotationCanvasMap?.set('marker', colour);
            if (pause && transform?.[5] < -500) {
                entered.resolve();
                return {
                    promise: delayed.promise,
                    cancel: () => delayed.reject(Error('cancelled')),
                };
            }
            return { promise: Promise.resolve() };
        },
    };
    const pdf = new PdfSource(
        { OPS, Util, AnnotationMode },
        { numPages: 1, getPage: async () => sheet, destroy: async () => {} },
    );
    const render = (signal) =>
        pdf.render(target, 1, { retain: true, extractText: false, layers, signal });
    globalThis.document = {
        createElement: () => ({
            getContext() {
                return { canvas: this };
            },
        }),
    };
    try {
        await render();
        assert.equal(layers.canvases.get('marker'), 'red');
        assert.equal(copies.length, 1);
        copies.length = 0;
        colour = 'blue';
        pause = true;
        const controller = new AbortController();
        const pending = render(controller.signal);
        await entered.promise;
        controller.abort();
        await pending;
        assert.equal(copies.length, 0);
        assert.equal(layers.canvases.get('marker'), 'red');
        pause = false;
        paints.length = 0;
        await render();
        assert.equal(layers.canvases.get('marker'), 'blue');
        assert.deepEqual(paints, [
            [28, 40, [1, 0, 0, 1, -58, -118], AnnotationMode.ENABLE_FORMS],
            [28, 40, [1, 0, 0, 1, -58, -1078], AnnotationMode.DISABLE],
        ]);
        assert.deepEqual(
            copies.map((copy) => copy.slice(1)),
            [
                [0, 0, 28, 40, 58, 118, 28, 40],
                [0, 0, 28, 40, 58, 1078, 28, 40],
            ],
        );
        await render();
        assert.equal(paints.length, 2);
        assert.equal(copies.length, 2);
        assert.equal(layers.canvases.get('marker'), 'blue');
    } finally {
        globalThis.document = prior;
        await pdf.dispose();
    }
});

test('PDF preview keeps the previous static raster, discards old pages and cancels obsolete paints', async () => {
    const { PdfSource } = await import('../../../app/src/document/pdf-source.js');
    const previous = globalThis.document;
    const delayed = Promise.withResolvers(),
        entered = deferred();
    const paints = [];
    const target = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: (canvas) => paints.push(canvas.label) }),
    };
    const tasks = [];
    let cancelled = false;
    globalThis.document = {
        createElement: () => ({
            getContext() {
                return { canvas: this };
            },
        }),
    };
    const pdf = new PdfSource(
        { AnnotationMode: { ENABLE_FORMS: 1 } },
        {
            numPages: 4,
            async getPage(page) {
                return {
                    getViewport: ({ scale }) => ({ width: scale * 100, height: scale * 100 }),
                    render({ canvasContext, annotationCanvasMap }) {
                        tasks.push(page);
                        canvasContext.canvas.label = annotationCanvasMap ? 'widget' : page;
                        if (page !== 4) return { promise: Promise.resolve() };
                        entered.resolve();
                        return {
                            promise: delayed.promise,
                            cancel() {
                                cancelled = true;
                                delayed.reject(Error('cancelled'));
                            },
                        };
                    },
                };
            },
            async destroy() {},
        },
    );
    const render = (page, options = {}) =>
        pdf.render(target, page, { extractText: false, retain: true, ...options });
    try {
        for (const page of [1, 2, 1, 3, 2]) await render(page);
        assert.deepEqual(tasks, [1, 2, 3, 2]);
        assert.deepEqual(paints, [1, 2, 1, 3, 2]);
        await render(2, { layers: { canvases: new Map() } });
        assert.equal(paints.at(-1), 'widget');
        const controller = new AbortController();
        const pending = render(4, { signal: controller.signal });
        await entered.promise;
        controller.abort();
        await pending;
        assert.ok(cancelled);
        assert.equal(pdf.page, 2);
        assert.equal(paints.at(-1), 'widget');
    } finally {
        globalThis.document = previous;
        await pdf.dispose();
    }
});

test('PDF source publishes page identity and pixels together and discards stale activations', async () => {
    const { PdfSource } = await import('../../../app/src/document/pdf-source.js');
    const old = globalThis.document,
        delayed = deferred(),
        entered = deferred();
    const canvas = () => ({
        width: 0,
        height: 0,
        draws: 0,
        getContext() {
            return { drawImage: () => this.draws++ };
        },
    });
    globalThis.document = { createElement: () => canvas() };
    const view = { width: 100, height: 100, scale: 1, transform: [1, 0, 0, 1, 0, 0] };
    const source = new PdfSource(
        { Util: { transform: (_a, b) => b } },
        {
            numPages: 3,
            async getPage(n) {
                return {
                    getViewport: () => view,
                    render: () => ({ promise: Promise.resolve() }),
                    async getTextContent() {
                        if (n === 2) {
                            entered.resolve();
                            await delayed.promise;
                        }
                        if (n === 3) throw Error('text decode');
                        return { items: [] };
                    },
                };
            },
            async destroy() {},
        },
    );
    try {
        const target = canvas();
        let current = true;
        const render = source.render(target, 2, { isCurrent: () => current });
        await entered.promise;
        assert.equal(source.page, 1);
        assert.equal(target.draws, 0);
        current = false;
        delayed.resolve();
        await render;
        assert.equal(source.page, 1);
        assert.equal(target.draws, 0);
        await assert.rejects(source.render(target, 3), /text decode/);
        assert.equal(target.draws, 0);
        assert.equal(source.page, 1);
        await source.render(target, 2);
        assert.equal(target.draws, 1);
        assert.equal(source.page, 2);
        const preview = canvas();
        await source.render(preview, 1, { activate: false });
        assert.equal(preview.draws, 1);
        assert.equal(source.page, 2);
        const { previewDocumentPage } = await import('../../../app/src/document/navigation.js');
        const fallback = canvas();
        let extracted = false;
        assert.equal(
            await previewDocumentPage(
                source,
                fallback,
                3,
                () => true,
                () => {
                    extracted = true;
                },
            ),
            true,
        );
        assert.equal(fallback.draws, 1);
        assert.equal(extracted, false);
        assert.equal(source.page, 2);
        await source.dispose();
        await assert.rejects(source.render(target, 1), /Invalid document page/);
    } finally {
        globalThis.document = old;
    }
});

test('document resource invalidates pending opens and navigation never commits a replaced document', async () => {
    const { DocumentResource, nextDocumentPage, previewDocumentPage } = await import(
        '../../../app/src/document/navigation.js'
    );
    const slowOpen = deferred(),
        opening = deferred(),
        slowRender = deferred(),
        entered = deferred(),
        disposed = [];
    const make = (id) => ({
        page: 1,
        count: 3,
        async render(_canvas, page, options) {
            if (id === 'old' && page === 2) {
                entered.resolve();
                await slowRender.promise;
            }
            if (options.isCurrent() && options.activate !== false) this.page = page;
            return [];
        },
        async dispose() {
            disposed.push(id);
        },
    });
    const owner = new DocumentResource(async (file) => {
        if (file === 'pending') {
            opening.resolve();
            return slowOpen.promise;
        }
        return make(file);
    });
    const late = owner.open('pending');
    await opening.promise;
    await owner.close();
    slowOpen.resolve(make('pending'));
    assert.equal(await late, null);
    assert.deepEqual(disposed, ['pending']);
    const old = await owner.open('old');
    const commits = [];
    const pending = owner.navigation.activate({}, 2, { committed: () => commits.push('old') });
    await entered.promise;
    assert(owner.navigation.busy);
    assert.equal(await owner.navigation.activate({}, 3), false);
    const fresh = await owner.open('new');
    assert.equal(owner.navigation.busy, false);
    assert.equal(nextDocumentPage(fresh, true), 2);
    assert.equal(nextDocumentPage(fresh, false), undefined);
    assert.equal(
        await owner.navigation.activate({}, 2, { committed: () => commits.push('new') }),
        true,
    );
    slowRender.resolve();
    assert.equal(await pending, false);
    assert.deepEqual(commits, ['new']);
    assert.equal(old.page, 1);
    assert.equal(fresh.page, 2);
    assert.equal(await previewDocumentPage(fresh, {}, 1, () => true), true);
    assert.equal(fresh.page, 2);
    await assert.rejects(
        previewDocumentPage(fresh, {}, 4, () => true),
        /outside/,
    );
    await owner.close();
    assert.deepEqual(disposed, ['pending', 'old', 'new']);
});

test('review does not advance the presented time when the document page did not activate', async () => {
    const session = {
        kind: 'pdf',
        events: [],
        duration: 200,
        stimulusEvents: [
            { page: 1, timeMs: 0 },
            { page: 2, timeMs: 100 },
        ],
    };
    const player = new ReviewPlayer(
        {
            source: () => ({ session, page: 1, blocked: false }),
            renderPage: async () => {},
            positionChanged: () => assert.fail('unrendered page presented'),
            playingChanged: () => {},
        },
        () => 0,
    );
    await assert.rejects(player.seek(150), /could not be activated/);
    assert.equal(player.time, 0);
    assert.equal(player.playing, false);
});

test('provider field publishing deduplicates a stable identity and recovers after error', () => {
    const fields = new ProviderFieldsStore();
    let changes = 0;
    fields.subscribe('primary', () => changes++);
    fields.publish('primary', null, {}, () => {}, false, 'model-a');
    fields.publish('primary', null, {}, () => {}, false, 'model-a');
    assert.equal(changes, 1);
    fields.error('primary', 'bad provider');
    fields.publish('primary', null, {}, () => {}, false, 'model-a');
    assert.equal(changes, 3);
    assert.equal(fields.snapshot('primary').error, '');
    fields.publish('primary', null, {}, () => {}, false, 'model-b');
    assert.equal(changes, 4);
});

test('PDF zoom changes raster density without changing the logical size or reusing a smaller page', async () => {
    const { PdfSource, previewPixelWidth } = await import(
        '../../../app/src/document/pdf-source.js'
    );
    const old = globalThis.document;
    const canvas = { width: 0, height: 0, dataset: {}, getContext: () => ({ drawImage() {} }) };
    const paints = [];
    globalThis.document = { createElement: () => ({ getContext: () => ({}) }) };
    const pdf = new PdfSource(
        {},
        {
            numPages: 1,
            async getPage() {
                return {
                    getViewport: ({ scale }) => ({
                        scale,
                        width: 612 * scale,
                        height: 792 * scale,
                    }),
                    render({ viewport }) {
                        paints.push(viewport.width);
                        return { promise: Promise.resolve() };
                    },
                };
            },
            async destroy() {},
        },
    );
    const base = { width: 1224, height: 1584 };
    const paint = (width) =>
        pdf.render(canvas, 1, {
            pixelWidth: previewPixelWidth(base, width),
            retain: true,
            extractText: false,
        });
    try {
        await paint(400);
        assert.equal(canvas.width, 1224);
        await paint(2216);
        assert.equal(canvas.width, 2304);
        assert.equal(canvas.dataset.visualWidth, '1224');
        assert.equal(canvas.dataset.visualHeight, '1584');
        await paint(2220);
        assert.equal(paints.length, 2);
        await paint(50000);
        assert.ok(canvas.width * canvas.height <= 8_000_000);
        assert.ok(Math.max(canvas.width, canvas.height) <= 4096);
        await paint(400);
        assert.equal(canvas.width, 1224);
        assert.equal(paints.length, 4);
    } finally {
        globalThis.document = old;
        await pdf.dispose();
    }
});
