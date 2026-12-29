// tests/integration/sessions/session-transport.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    composeSourceCollection,
    sourceCollection,
} from '../../../app/src/session/source-collection.js';
import { mediaPosition } from '../../../app/src/streaming/playback.js';
import { bindVideoFrames } from '../../../app/src/viewers/frame-input.js';
import { mountedFrameProvider } from '../../../app/src/viewers/frame-providers.js';
import {
    localMediaReady,
    MediaTransport,
    mappedMediaReady,
    mappedMediaTarget,
} from '../../../app/src/viewers/media-transport.js';
import { SessionClock, SourcePlaybackClocks } from '../../../app/src/viewers/session-clock.js';
import {
    companionViewportState,
    resolveViewportSource,
    viewportRegistry,
} from '../../../app/src/viewers/viewport.js';

const a = { sessionStartMs: 0, sourceStartMs: 1000, sourceEndMs: 4000 };
const b = { sessionStartMs: 2000, sourceStartMs: 500, sourceEndMs: 4500 };
const flush = () => new Promise((resolve) => setImmediate(resolve));
class Decoder extends EventTarget {
    currentTime = 0;
    duration = 5;
    readyState = 4;
    seeking = false;
    paused = true;
    ended = false;
    plays = 0;
    play() {
        this.plays++;
        this.paused = false;
        return Promise.resolve();
    }
    pause() {
        this.paused = true;
    }
}
const input = (name, mime) => ({ name, mime, blob: new Blob(['data'], { type: mime }) });

// Look through the frame and crop layers without coupling playback tests to
// the layout of the visual surface.
function mountedVideo(stage) {
    assert.equal(stage.dataset.visualSurface, '');
    const videos = [];
    function visit(element) {
        if (element instanceof HTMLVideoElement) videos.push(element);
        else for (const child of element.children) visit(child);
    }
    visit(stage);
    assert.equal(videos.length, 1);
    return videos[0];
}

test('one session clock drives trimmed and offset decoders, including source gaps and decoded end', async () => {
    let now = 0;
    const clock = new SessionClock(() => now);
    clock.configurePlayback(6000);
    const first = new Decoder(),
        second = new Decoder();
    second.duration = 2;
    const ta = new MediaTransport(first, assert.fail),
        tb = new MediaTransport(second, assert.fail);
    const synchronize = () => {
        ta.update(
            mappedMediaTarget(a, clock.snapshot.positionMs, first.duration),
            clock.snapshot.playing,
        );
        tb.update(
            mappedMediaTarget(b, clock.snapshot.positionMs, second.duration),
            clock.snapshot.playing,
        );
    };
    const unsubscribe = clock.subscribe(synchronize);
    synchronize();
    assert.equal(clock.snapshot.timeSpace, 'session');
    assert.equal(first.currentTime, 1);
    assert.equal(second.currentTime, 0.5);
    clock.startPlayback();
    await flush();
    assert.equal(first.paused, false);
    assert.equal(second.paused, true);
    now = 2500;
    clock.tick();
    await flush();
    assert.equal(first.currentTime, 3.5);
    assert.equal(second.currentTime, 1);
    assert.equal(second.paused, false);
    now = 3200;
    clock.tick();
    assert.equal(first.paused, true);
    assert.equal(first.currentTime, 4);
    assert.equal(second.paused, false);
    now = 3750;
    clock.tick();
    assert.equal(second.paused, true);
    assert.equal(second.currentTime, 2);
    assert.equal(clock.snapshot.playing, true);
    now = 6000;
    clock.tick();
    assert.equal(clock.snapshot.playing, false);
    assert.equal(clock.snapshot.positionMs, 6000);
    clock.seekPlayback(2400);
    assert.equal(second.currentTime, 0.9);
    assert.equal(second.paused, true);
    clock.media(1200, 5000);
    assert.equal(clock.snapshot.timeSpace, 'source');
    assert.equal(clock.snapshot.positionMs, 1200);
    unsubscribe();
    ta.dispose();
    tb.dispose();
});

test('media decoder readiness and recorded offsets share the same bounded mapping', () => {
    const d = new Decoder();
    d.currentTime = 1;
    assert.equal(mappedMediaReady(a, 0, d), true);
    d.currentTime = 0.95;
    assert.equal(mappedMediaReady(a, 0, d), false);
    d.currentTime = 1.1;
    assert.equal(mappedMediaReady(a, 0, d, 0.035), false);
    d.currentTime = 1;
    d.seeking = true;
    assert.equal(mappedMediaReady(a, 0, d), false);
    d.seeking = false;
    d.readyState = 1;
    assert.equal(mappedMediaReady(a, 0, d), false);
    d.readyState = 4;
    assert.equal(mappedMediaReady(a, 3000, d), false);
    const track = { firstMs: 1000, lastMs: 4000 };
    assert.deepEqual(
        mediaPosition(track, 2250, 5, 250),
        mappedMediaTarget({ sessionStartMs: 1250, sourceStartMs: 0, sourceEndMs: 3000 }, 2250, 5),
    );
    assert.deepEqual(
        mappedMediaTarget({ sessionStartMs: -1000, sourceStartMs: 500, sourceEndMs: 4000 }, 0, 1),
        { seconds: 1, active: false },
    );
});

test('pending decoder seeks converge at pause, and stale play outcomes cannot restart disposed media', async () => {
    const d = new Decoder();
    let resolvePlay;
    d.play = () => {
        d.plays++;
        return new Promise((resolve) => {
            resolvePlay = () => {
                d.paused = false;
                resolve();
            };
        });
    };
    const transport = new MediaTransport(d, assert.fail);
    d.seeking = true;
    transport.update({ seconds: 2, active: true }, false, true);
    assert.equal(d.currentTime, 0);
    d.seeking = false;
    transport.update({ seconds: 2, active: true }, false);
    assert.equal(d.currentTime, 2);
    transport.update({ seconds: 2, active: true }, true);
    transport.update({ seconds: 2, active: true }, true);
    assert.equal(d.plays, 1);
    transport.update({ seconds: 0, active: false }, true);
    resolvePlay();
    await flush();
    assert.equal(d.paused, true);
    transport.update({ seconds: 1, active: true }, true);
    transport.dispose();
    resolvePlay();
    await flush();
    assert.equal(d.paused, true);
    transport.update({ seconds: 3, active: true }, true);
    assert.equal(d.currentTime, 1);
    assert.equal(d.plays, 2);
});

test('failed playback reports once and permits explicit pause and retry', async () => {
    const d = new Decoder(),
        errors = [];
    d.play = () => {
        d.plays++;
        return Promise.reject(new Error('blocked'));
    };
    const transport = new MediaTransport(d, (error) => errors.push(String(error)));
    transport.update({ seconds: 1, active: true }, true);
    await flush();
    transport.update({ seconds: 1, active: true }, true);
    await flush();
    assert.equal(d.plays, 1);
    assert.equal(errors.length, 1);
    transport.update({ seconds: 1, active: true }, false);
    d.play = Decoder.prototype.play;
    transport.update({ seconds: 1, active: true }, true);
    await flush();
    assert.equal(d.paused, false);
    assert.equal(d.plays, 2);
    transport.dispose();
});

test('companion renderer is recipe registered, independently bound and does not borrow unmapped transport', async () => {
    const root = await composeSourceCollection([
        { sample: input('a.webm', 'video/webm'), timeMapping: a },
        { sample: input('b.wav', 'audio/wav'), timeMapping: b },
        { sample: input('c.webm', 'video/webm') },
    ]);
    const [first, second, third] = sourceCollection(root).sources;
    const renderer = viewportRegistry.get({ id: 'media.reference', version: 1 });
    assert.equal(typeof (await renderer.load()).mount, 'function');
    const view = {
        id: 'companion',
        renderer: { id: renderer.id, version: 1 },
        source: 'companion',
    };
    assert.equal(
        resolveViewportSource(view, first.sample, renderer, second.ref.instanceId),
        second.sample,
    );
    const state = {
        annotations: [],
        positionMs: 3500,
        sessionPositionMs: 2500,
        playing: true,
        sourceActive: true,
        sourceVisible: true,
        annotationsVisible: true,
    };
    const derived = companionViewportState(first.sample, second.sample, state, []);
    assert.equal(derived.positionMs, 1000);
    assert.equal(derived.playing, true);
    assert.equal(derived.sourceActive, true);
    const primaryGap = companionViewportState(
        first.sample,
        second.sample,
        { ...state, sourceActive: false, annotationsVisible: false },
        [],
    );
    assert.equal(primaryGap.annotationsVisible, true);
    assert.equal(primaryGap.playing, true);
    const gap = companionViewportState(
        first.sample,
        second.sample,
        { ...state, sessionPositionMs: 1000 },
        [],
    );
    assert.equal(gap.positionMs, 500);
    assert.equal(gap.sourceActive, false);
    assert.equal(gap.playing, false);
    const unmapped = companionViewportState(first.sample, third.sample, state, []);
    assert.equal(unmapped.playing, false);
    assert.equal(unmapped.sourceActive, false);
});

test('mapped frame binding delegates inspection to session clock and rejects unavailable capture', async () => {
    const video = new Decoder();
    video.src = 'blob:mapped';
    video.currentTime = 1.5;
    video.paused = false;
    const source = input('frame.webm', 'video/webm');
    let available = false,
        ended = false,
        inspected;
    const binding = bindVideoFrames(source, video, video.src, {
        available: () => available,
        pause: () => video.pause(),
        inspect: (ms) => {
            inspected = ms;
        },
        ended: () => ended,
    });
    const frames = binding.source.playback,
        signal = new AbortController().signal;
    assert.equal(frames.position().playing, false);
    await assert.rejects(binding.source.capture(signal), /coverage/);
    await assert.rejects(frames.capture(signal), /coverage/);
    available = true;
    assert.equal(frames.position().playing, true);
    frames.inspect(2000);
    assert.equal(inspected, 2000);
    assert.equal(video.currentTime, 1.5);
    ended = true;
    assert.equal(frames.position().ended, true);
    binding.dispose();
    assert.throws(() => frames.position(), /changed/);
});

test('optional media renderer mounts lazily, follows mapped positions, mutes independently and disposes its decoder', async (t) => {
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        classList = { add() {} };
        style = {};
        src = '';
        muted = false;
        removed = false;
        loaded = false;
        removeAttribute(name) {
            if (name === 'src') this.src = '';
        }
        remove() {
            this.removed = true;
        }
        load() {
            this.loaded = true;
        }
    }
    class Element {
        style = { setProperty() {} };
        dataset = {};
        children = [];
        append(...elements) {
            this.children.push(...elements);
        }
        textContent = '';
        removed = false;
        setAttribute() {}
        remove() {
            this.removed = true;
        }
    }
    globalThis.HTMLVideoElement = Media;
    globalThis.document = {
        createElement: (kind) =>
            kind === 'video' || kind === 'audio' ? new Media() : new Element(),
    };
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const children = [],
        host = {
            append(...elements) {
                children.push(...elements);
            },
        };
    const module = await viewportRegistry.get({ id: 'media.reference', version: 1 }).load();
    const viewport = await module.mount(
        host,
        input('a.webm', 'video/webm'),
        new AbortController().signal,
    );
    const [stage, status, mute] = children;
    const media = mountedVideo(stage);
    assert.equal(media.muted, true);
    assert.equal(media.playsInline, true);
    assert.ok(media.src.startsWith('blob:'));
    const state = {
        annotations: [],
        positionMs: 2000,
        playing: true,
        sourceActive: true,
        sourceVisible: true,
        annotationsVisible: false,
    };
    viewport.update(state);
    await flush();
    assert.equal(media.currentTime, 2);
    assert.equal(media.paused, false);
    assert.equal(media.style.visibility, 'visible');
    assert.match(status.textContent, /Following session/);
    mute.onclick();
    assert.equal(media.muted, false);
    viewport.update({ ...state, positionMs: 3000, sourceActive: false, playing: false });
    assert.equal(media.paused, true);
    assert.equal(media.style.visibility, 'hidden');
    viewport.dispose();
    assert.equal(media.src, '');
    assert.equal(media.loaded, true);
    assert.ok(children.every((child) => child.removed));
});

test('primary and reference video providers capture without pausing mapped playback', async (t) => {
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement,
        oldCanvas = globalThis.OffscreenCanvas;
    class Media extends Decoder {
        classList = { add() {} };
        style = {};
        src = '';
        muted = false;
        videoWidth = 20;
        videoHeight = 10;
        removeAttribute(name) {
            if (name === 'src') this.src = '';
        }
        remove() {}
        load() {}
    }
    class Element {
        style = { setProperty() {} };
        dataset = {};
        children = [];
        append(...elements) {
            this.children.push(...elements);
        }
        textContent = '';
        setAttribute() {}
        remove() {}
    }
    globalThis.HTMLVideoElement = Media;
    globalThis.document = {
        createElement: (kind) =>
            kind === 'video' || kind === 'audio' ? new Media() : new Element(),
    };
    globalThis.OffscreenCanvas = class {
        getContext() {
            return {
                drawImage(video) {
                    assert.equal(video.paused, false);
                },
            };
        }
        async convertToBlob() {
            return new Blob(['frame'], { type: 'image/png' });
        }
    };
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
        globalThis.OffscreenCanvas = oldCanvas;
    });
    const root = await composeSourceCollection([
        { sample: input('primary.webm', 'video/webm'), timeMapping: a },
        { sample: input('companion.webm', 'video/webm'), timeMapping: b },
    ]);
    const [primary, companion] = sourceCollection(root).sources;
    const video = new Media();
    video.src = 'blob:primary';
    video.currentTime = 3.5;
    video.paused = false;
    let paused = 0;
    const binding = bindVideoFrames(primary.sample, video, video.src, {
        available: () => true,
        pause: () => {
            paused++;
            video.pause();
        },
        inspect() {},
        ended: () => false,
    });
    const children = [],
        host = {
            append(...elements) {
                children.push(...elements);
            },
        },
        signal = new AbortController().signal;
    const module = await viewportRegistry.get({ id: 'media.reference', version: 1 }).load();
    const viewport = await module.mount(host, companion.sample, signal);
    try {
        viewport.update({
            annotations: [],
            positionMs: 1000,
            sessionPositionMs: 2500,
            playing: true,
            sourceActive: true,
            sourceVisible: true,
            annotationsVisible: false,
        });
        await flush();
        const provider = mountedFrameProvider(companion.sample);
        assert.equal(provider.continuous, true);
        const frames = await Promise.all([
            binding.source.capture(signal, 'playback'),
            provider.capture(signal, 'playback'),
        ]);
        assert.deepEqual(
            frames.map((f) => f.timeMs),
            [3500, 1000],
        );
        assert.equal(paused, 0);
        assert.equal(video.paused, false);
        assert.equal(mountedVideo(children[0]).paused, false);
        await assert.rejects(provider.capture(signal, 'paused'), /aligned companion/);
    } finally {
        viewport.dispose();
        binding.dispose();
    }
    assert.equal(mountedFrameProvider(companion.sample), undefined);
});

test('independent companion clocks advance, pause, seek and retire only their own source', () => {
    let now = 0;
    const clocks = new SourcePlaybackClocks(() => now);
    clocks.duration('a', 4000);
    clocks.duration('b', 2000);
    clocks.toggle('a');
    clocks.toggle('b');
    now = 500;
    assert.equal(clocks.tick(), true);
    assert.equal(clocks.get('a').snapshot.positionMs, 500);
    assert.equal(clocks.get('b').snapshot.positionMs, 500);
    const revision = clocks.get('a').snapshot.revision;
    clocks.duration('a', 4000);
    assert.equal(clocks.get('a').snapshot.revision, revision);
    clocks.seek('b', 1000);
    assert.equal(clocks.get('b').snapshot.playing, false);
    assert.equal(clocks.get('a').snapshot.playing, true);
    now = 4500;
    clocks.tick();
    assert.equal(clocks.get('a').snapshot.positionMs, 4000);
    assert.equal(clocks.get('a').snapshot.playing, false);
    clocks.toggle('a');
    assert.equal(clocks.get('a').snapshot.positionMs, 0);
    const retired = clocks.get('a');
    clocks.retain(['b']);
    assert.equal(retired.snapshot.playing, false);
    assert.equal(clocks.get('a').snapshot.durationMs, 0);
});

test('unmapped companion state is source-local and mapped state ignores local clock', async () => {
    const root = await composeSourceCollection([
        { sample: input('a.webm', 'video/webm'), timeMapping: a },
        { sample: input('b.wav', 'audio/wav'), timeMapping: b },
        { sample: input('c.webm', 'video/webm') },
    ]);
    const [first, second, third] = sourceCollection(root).sources;
    const state = {
        annotations: [],
        positionMs: 3500,
        sessionPositionMs: 2500,
        playing: false,
        sourceActive: true,
        sourceVisible: true,
        annotationsVisible: true,
    };
    const local = { positionMs: 750, playing: true, localMedia: true };
    const derived = companionViewportState(first.sample, third.sample, state, [], local);
    assert.equal(derived.positionMs, 750);
    assert.equal(derived.sessionPositionMs, undefined);
    assert.equal(derived.playing, true);
    assert.equal(derived.sourceActive, true);
    const mapped = companionViewportState(first.sample, second.sample, state, [], local);
    assert.equal(mapped.positionMs, 1000);
    assert.equal(mapped.playing, false);
    assert.equal(mapped.localMedia, undefined);
    const d = new Decoder();
    d.currentTime = 0.75;
    assert.equal(localMediaReady(750, d), true);
    assert.equal(localMediaReady(0, d), false);
    d.seeking = true;
    assert.equal(localMediaReady(750, d), false);
    d.seeking = false;
    d.currentTime = 5;
    assert.equal(localMediaReady(5000, d), false);
});

test('unmapped reference media reports duration and follows source-local transport', async (t) => {
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        style = {};
        src = '';
        muted = false;
        removeAttribute(name) {
            if (name === 'src') this.src = '';
        }
        remove() {}
        load() {}
    }
    class Element {
        textContent = '';
        setAttribute() {}
        remove() {}
    }
    globalThis.HTMLVideoElement = class extends Media {};
    globalThis.document = {
        createElement: (kind) => (kind === 'audio' ? new Media() : new Element()),
    };
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const children = [],
        host = {
            append(...elements) {
                children.push(...elements);
            },
        },
        commands = [];
    const module = await viewportRegistry.get({ id: 'media.reference', version: 1 }).load();
    const viewport = await module.mount(
        host,
        input('audio.wav', 'audio/wav'),
        new AbortController().signal,
        { commit: () => false, transport: (c) => commands.push(c) },
    );
    try {
        const state = {
            annotations: [],
            positionMs: 800,
            localMedia: true,
            playing: true,
            sourceActive: true,
            sourceVisible: true,
            annotationsVisible: false,
        };
        viewport.update(state);
        await flush();
        assert.equal(children[0].currentTime, 0.8);
        assert.equal(children[0].paused, false);
        assert.match(children[1].textContent, /Playing source/);
        assert.deepEqual(commands, [{ type: 'duration', durationMs: 5000 }]);
        viewport.update({ ...state, positionMs: 1000, playing: false });
        assert.equal(children[0].paused, true);
        assert.equal(children[0].currentTime, 1);
        assert.equal(commands.length, 1);
        viewport.update({ ...state, positionMs: 5000, playing: false });
        assert.equal(children[0].style.visibility, 'hidden');
    } finally {
        viewport.dispose();
    }
});

test('collection decoder leases reuse media on return and isolate duplicate content', async (t) => {
    const { MediaDecoderPool } = await import('../../../app/src/viewers/media-decoders.js');
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        src = '';
        error = null;
        loads = 0;
        removed = 0;
        removeAttribute(name) {
            if (name === 'src') this.src = '';
        }
        remove() {
            this.removed++;
        }
        load() {
            this.loads++;
        }
    }
    globalThis.document = { createElement: () => new Media() };
    globalThis.HTMLVideoElement = Media;
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const sample = input('first.webm', 'video/webm'),
        copy = { ...sample, name: 'second.webm' };
    const pool = new MediaDecoderPool(2);
    t.after(() => pool.clear());
    const first = pool.acquire(sample),
        second = pool.acquire(copy);
    assert.notEqual(first.media, second.media);
    assert.notEqual(first.url, second.url);
    first.media.currentTime = 2.25;
    await first.media.play();
    first.release();
    assert.equal(first.media.paused, true);
    assert.equal(first.media.src, first.url);
    assert.equal(first.media.loads, 0);
    const returned = pool.acquire(sample);
    assert.equal(returned.media, first.media);
    assert.equal(returned.url, first.url);
    assert.equal(returned.media.currentTime, 2.25);
    first.release();
    assert.equal(returned.media.src, returned.url);
    const concurrent = pool.acquire(sample);
    assert.notEqual(concurrent.media, returned.media);
    returned.release();
    concurrent.release();
    second.release();
    pool.clear();
    assert.equal(first.media.src, '');
    assert.equal(second.media.src, '');
    assert.equal(concurrent.media.src, '');
    assert.equal(first.media.loads, 1);
    assert.equal(second.media.loads, 1);
    assert.equal(concurrent.media.loads, 1);
});

test('decoder cache retires removed sources, preserves active leases and cannot inherit old transport authority', async (t) => {
    const { MediaDecoderPool } = await import('../../../app/src/viewers/media-decoders.js');
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        src = '';
        error = null;
        load() {
            this.loads = (this.loads ?? 0) + 1;
        }
        remove() {}
        removeAttribute() {
            this.src = '';
        }
    }
    globalThis.document = { createElement: () => new Media() };
    globalThis.HTMLVideoElement = Media;
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const pool = new MediaDecoderPool(),
        a = input('a.webm', 'video/webm'),
        b = input('b.webm', 'video/webm');
    const active = pool.acquire(a),
        idle = pool.acquire(b);
    idle.release();
    const transport = new MediaTransport(active.media, assert.fail);
    transport.update({ seconds: 2, active: true }, true);
    await flush();
    active.release();
    assert.equal(active.media.paused, true);
    active.media.paused = false;
    active.media.dispatchEvent(new Event('play'));
    assert.equal(active.media.paused, true);
    const next = pool.acquire(a);
    await next.media.play();
    transport.update({ seconds: 3, active: true }, false);
    transport.dispose();
    assert.equal(next.media.paused, false);
    assert.equal(next.media.currentTime, 2);
    pool.retain([a]);
    assert.equal(idle.media.src, '');
    assert.equal(next.media.src, next.url);
    pool.clear();
    assert.equal(next.media.src, next.url);
    next.release();
    assert.equal(next.media.src, '');
    assert.equal(next.media.loads, 1);
});

test('leased decoder identity survives collection reconstruction but not different source instances', async (t) => {
    const { MediaDecoderPool } = await import('../../../app/src/viewers/media-decoders.js');
    const { editSources } = await import('../../../app/src/session/source-edit.js');
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        src = '';
        load() {}
        remove() {}
        removeAttribute() {
            this.src = '';
        }
    }
    globalThis.document = { createElement: () => new Media() };
    globalThis.HTMLVideoElement = Media;
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const source = input('a.webm', 'video/webm'),
        root = await composeSourceCollection([
            { sample: source },
            { sample: { ...source, name: 'b.webm' } },
        ]);
    const [a, b] = sourceCollection(root).sources,
        pool = new MediaDecoderPool();
    t.after(() => pool.clear());
    const lease = pool.acquire(a.sample);
    lease.release();
    const result = await editSources(root, [], {
        type: 'rename',
        id: a.ref.instanceId,
        name: 'renamed.webm',
    });
    const members = sourceCollection(result.root).sources,
        renamed = members.find((m) => m.ref.instanceId === a.ref.instanceId);
    assert.notEqual(renamed.sample, a.sample);
    pool.retain(members.map((m) => m.sample));
    const returned = pool.acquire(renamed.sample),
        other = pool.acquire(b.sample);
    assert.equal(returned.media, lease.media);
    assert.notEqual(other.media, lease.media);
    returned.release();
    other.release();
});

test('reference media renderer releases its frame provider before reusing its cached decoder', async (t) => {
    const { MediaDecoderPool } = await import('../../../app/src/viewers/media-decoders.js');
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        classList = { add() {} };
        style = {};
        src = '';
        muted = false;
        load() {}
        remove() {}
        removeAttribute() {
            this.src = '';
        }
    }
    class Element {
        style = { setProperty() {} };
        dataset = {};
        children = [];
        append(...elements) {
            this.children.push(...elements);
        }
        textContent = '';
        setAttribute() {}
        remove() {}
    }
    globalThis.document = {
        createElement: (kind) => (kind === 'video' ? new Media() : new Element()),
    };
    globalThis.HTMLVideoElement = Media;
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const pool = new MediaDecoderPool(),
        sample = input('a.webm', 'video/webm'),
        module = await viewportRegistry.get({ id: 'media.reference', version: 1 }).load();
    const children = [],
        host = {
            append(...elements) {
                children.push(...elements);
            },
        },
        signal = new AbortController().signal;
    const viewport = await module.mount(host, sample, signal, undefined, { mediaDecoders: pool });
    const first = mountedVideo(children[0]),
        provider = mountedFrameProvider(sample);
    assert.ok(provider);
    viewport.dispose();
    assert.equal(mountedFrameProvider(sample), undefined);
    assert.ok(first.src.startsWith('blob:'));
    await assert.rejects(provider.capture(signal), /disposed/);
    const secondMount = children.length;
    const next = await module.mount(host, sample, signal, undefined, { mediaDecoders: pool });
    assert.equal(mountedVideo(children[secondMount]), first);
    assert.notEqual(mountedFrameProvider(sample), provider);
    next.dispose();
    pool.clear();
    assert.equal(first.src, '');
});

test('frame bindings reject a returned primary decoder before deferred cleanup', async () => {
    const video = new Decoder();
    video.src = 'blob:example';
    let active = true;
    const binding = bindVideoFrames(
        input('a.webm', 'video/webm'),
        video,
        video.src,
        undefined,
        () => active,
    );
    assert.equal(binding.source.playback.position().timeMs, 0);
    active = false;
    assert.throws(() => binding.source.playback.position(), /changed/);
    await assert.rejects(binding.source.capture(new AbortController().signal), /changed/);
    binding.dispose();
});

test('decoder lease transfer invalidates delayed play completion and bounds idle resources', async (t) => {
    const { MediaDecoderPool } = await import('../../../app/src/viewers/media-decoders.js');
    const oldDocument = globalThis.document,
        oldVideo = globalThis.HTMLVideoElement;
    class Media extends Decoder {
        src = '';
        load() {}
        remove() {}
        removeAttribute() {
            this.src = '';
        }
    }
    globalThis.document = { createElement: () => new Media() };
    globalThis.HTMLVideoElement = Media;
    t.after(() => {
        globalThis.document = oldDocument;
        globalThis.HTMLVideoElement = oldVideo;
    });
    const pool = new MediaDecoderPool(1),
        sample = input('a.webm', 'video/webm');
    const old = pool.acquire(sample);
    let finish;
    old.media.play = () =>
        new Promise((resolve) => {
            finish = resolve;
        });
    const transport = new MediaTransport(old.media, assert.fail);
    transport.update({ seconds: 1, active: true }, true);
    assert.ok(finish);
    old.release();
    const current = pool.acquire(sample);
    assert.equal(current.media, old.media);
    current.media.paused = false;
    finish();
    await flush();
    assert.equal(current.media.paused, false);
    current.release();
    const next = pool.acquire(input('b.wav', 'audio/wav'));
    next.release();
    assert.equal(current.media.src, '');
    assert.equal(next.media.src, next.url);
    pool.clear();
    assert.equal(next.media.src, '');
});

test('recorded playback holds the published clock until every visible reader is ready', () => {
    let now = 0;
    const clock = new SessionClock(() => now);
    const camera = Symbol('camera');
    const lidar = Symbol('lidar');
    clock.configurePlayback(10_000, 'source');
    clock.startPlayback();
    now = 300;
    clock.tick();
    now = 340;
    clock.setPlaybackBuffering(camera, true);
    clock.setPlaybackBuffering(lidar, true);
    now = 1700;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 300);
    assert.equal(clock.snapshot.playing, true);
    clock.setPlaybackBuffering(camera, false);
    now = 2200;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 300);
    clock.pausePlayback();
    assert.equal(clock.snapshot.playing, false);
    clock.setPlaybackRate(2);
    clock.startPlayback();
    now = 3000;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 300);
    clock.setPlaybackBuffering(lidar, false);
    now = 3200;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 700);
    clock.setPlaybackBuffering(camera, true);
    clock.seekPlayback(2000);
    now = 4000;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 2000);
    clock.reset();
    clock.configurePlayback(1000, 'source');
    clock.startPlayback();
    now = 4100;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 200);
});

test('recorded observation intervals skip real gaps without remapping source time', async () => {
    const { observationCoverage } = await import(
        '../../../app/src/viewers/observation-coverage.js'
    );
    const spans = observationCoverage(
        [0, 100, 200, 120000, 120100, 120200, 600000, 600100],
        610000,
    );
    let now = 0;
    const clock = new SessionClock(() => now);
    const camera = Symbol(),
        lidar = Symbol();
    clock.configurePlayback(610000, 'source');
    clock.setPlaybackCoverage(camera, spans);
    assert.equal(clock.snapshot.hasObservationGaps, true);
    clock.startPlayback();
    now = 400;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 120000);
    now += 100;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 120100);
    clock.pausePlayback();
    clock.seekPlayback(30000);
    assert.equal(clock.snapshot.positionMs, 30000);
    clock.setSkipObservationGaps(false);
    clock.startPlayback();
    now += 100;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 30100);
    clock.setSkipObservationGaps(true);
    clock.setPlaybackCoverage(lidar, [{ startMs: 0, endMs: 140000 }]);
    now += 100;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 30200);
    clock.setPlaybackCoverage(lidar);
    now += 100;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 120000);
    clock.setPlaybackBuffering(camera, true);
    now += 3000;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 120000);
    clock.setPlaybackBuffering(camera, false);
    now += 400;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 600000);
    now += 300;
    clock.tick();
    assert.equal(clock.snapshot.positionMs, 610000);
    assert.equal(clock.snapshot.playing, false);
    clock.reset();
    assert.equal(clock.snapshot.hasObservationGaps, false);
});
