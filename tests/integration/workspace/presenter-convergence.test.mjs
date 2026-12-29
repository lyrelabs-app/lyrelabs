// tests/integration/workspace/presenter-convergence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DocumentNavigation } from '../../../app/src/document/navigation.js';
import {
    clearFlowSample,
    selectedFlowSample,
    selectFlowSample,
} from '../../../app/src/flows/sample.js';
import { StimulusLifecycle } from '../../../app/src/media/stimulus-lifecycle.js';
import { setProjectScope } from '../../../app/src/projects/scope.js';
import { DocumentAttentionPass } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/document-pass.js';
import { PrimaryPredictionWorkspace } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-workspace.js';
import { DocumentReviewWorkspace } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/document/review-workspace.js';
import { createSession } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import { SessionReviewTransport } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review-transport.js';
import { StimulusSession } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/stimulus-session.js';
import { documentView } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/document-state.js';
import { transportView } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/transport-state.js';
import { PredictionSchedule } from '../../../app/src/streaming/prediction-schedule.js';

const noop = () => {};
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
};
const image = (name) => ({
    name,
    mime: 'image/png',
    blob: new Blob([name], { type: 'image/png' }),
});
const video = () => ({
    duration: 10,
    currentTime: 0,
    paused: true,
    ended: false,
    seeking: false,
    readyState: 2,
    pause() {
        this.paused = true;
    },
    async play() {
        this.paused = false;
    },
});
const reviewHost = (active, extra = {}) => ({
    active,
    kind: () => null,
    page: () => undefined,
    blocked: () => false,
    analysisOnly: () => false,
    renderPage: async () => {},
    enteringReview: noop,
    clearSelection: noop,
    presented: noop,
    selectVideoMode: noop,
    outsideMedia: noop,
    ...extra,
});

test('prediction scheduling is single flight, resets media deadlines and cannot renew an externally cancelled frame', async () => {
    const schedule = new PredictionSchedule();
    const gate = deferred(),
        entered = deferred();
    let adopted = 0;
    const first = schedule.run(async (request) => {
        entered.resolve();
        await gate.promise;
        assert.equal(request.current(), false);
        assert.equal(
            request.adoptFrame(() => adopted++),
            false,
        );
    });
    await entered.promise;
    assert.equal(schedule.pending, true);
    assert.equal(await schedule.run(async () => assert.fail('overlap')), undefined);
    schedule.stop();
    gate.resolve();
    await first;
    assert.equal(adopted, 0);
    assert.equal(schedule.pending, false);
    await schedule.run(async (request) => {
        const original = request.signal;
        assert.equal(
            request.adoptFrame(() => {
                schedule.invalidate();
                adopted++;
            }),
            true,
        );
        assert.equal(original.aborted, true);
        assert.equal(request.current(), true);
    });
    assert.equal(adopted, 1);
    schedule.commitDelay(200, 1000);
    assert.equal(schedule.readyForMedia(1199), false);
    assert.equal(schedule.readyForMedia(1200), true);
    schedule.resetTiming();
    assert.equal(schedule.readyForMedia(0), true);
});

test('primary prediction workspace commits through the scientific step and rejects a stale inference result', async () => {
    const session = createSession('Image', 'image'),
        gate = deferred(),
        entered = deferred();
    let blocked = false,
        current = true,
        commits = 0;
    const schedule = new PredictionSchedule();
    const input = {
        session,
        canvas: { width: 100, height: 100 },
        source: 'image',
        page: undefined,
        clock: () => 100,
        isCurrent: () => current,
        mode: 'free',
        objective: '',
        remote: false,
        server: null,
        engine: {
            name: 'fixture',
            backend: 'CPU',
            predict: async () => {
                if (blocked) {
                    entered.resolve();
                    await gate.promise;
                }
                return { fixation: { x: 0.4, y: 0.6, duration: 100 }, latency: 0 };
            },
        },
        spec: { name: 'fixture', kind: 'saliency' },
        checksum: null,
        optionsFor: () => ({}),
        regions: [],
        pass: new DocumentAttentionPass(),
        adaptive: false,
        automatic: false,
        budget: 16,
    };
    const workspace = new PrimaryPredictionWorkspace(schedule, video(), {
        input: () => input,
        complete: async () => undefined,
        present: () => commits++,
        starting: noop,
        stopped: noop,
        notice: noop,
        error: (error) => {
            throw error;
        },
    });
    await workspace.advance();
    assert.equal(session.events.length, 1);
    assert.equal(commits, 1);
    blocked = true;
    const pending = workspace.advance();
    await entered.promise;
    workspace.stop();
    current = false;
    gate.resolve();
    await pending;
    assert.equal(session.events.length, 1);
    assert.equal(commits, 1);
    assert.equal(schedule.pending, false);
});

test('review transport seeks recorded page visits and capture-relative video fixations on their correct time axes', async () => {
    let active = createSession('Pages', 'pdf'),
        kind = null,
        page = 1,
        entered = 0,
        now = 0;
    active.duration = 1000;
    active.stimulusEvents.push({ page: 2, timeMs: 500 });
    const element = video();
    const review = new SessionReviewTransport(
        element,
        reviewHost(() => active, {
            kind: () => kind,
            page: () => page,
            renderPage: async (value) => {
                page = value;
            },
            enteringReview: () => entered++,
        }),
        () => now,
    );
    review.clock.connect();
    now = 1000;
    await review.seekReview(700);
    assert.equal(page, 2);
    assert.equal(review.player.time, 700);
    assert.equal(entered, 1);
    assert.equal(review.replay, true);
    active = createSession('Capture', 'capture');
    active.mediaStartMs = 250;
    active.duration = 1250;
    active.events.push({ id: 'f', x: 0.5, y: 0.5, timestamp: 500, duration: 100 });
    kind = 'video';
    page = undefined;
    assert.equal(await review.selectFixation(active, 0), true);
    assert.equal(element.currentTime, 0.25);
    assert.equal(element.paused, true);
    await review.seek(100);
    assert.equal(element.currentTime, 0.1);
});

test('document workspace records visits only on exploration and advances through the common navigation owner', async () => {
    globalThis.ResizeObserver = class {
        observe() {}
    };
    const session = createSession('Pages', 'pdf');
    let replay = false,
        exploring = true,
        finished = 0;
    const source = {
            page: 1,
            count: 2,
            async render(_canvas, page, { isCurrent }) {
                if (isCurrent()) this.page = page;
                return [];
            },
        },
        navigation = new DocumentNavigation(() => source);
    const elements = {
        frame: { width: 100, height: 100 },
        viewport: { offsetWidth: 0, offsetHeight: 0, scrollTo: noop, classList: { toggle: noop } },
        surface: {},
        strip: {},
    };
    const workspace = new DocumentReviewWorkspace(elements, navigation, {
        source: () => source,
        active: () => session,
        replaying: () => replay,
        exploring: () => exploring,
        elapsed: () => 500,
        resetPrediction: noop,
        stopExploration: () => {
            exploring = false;
        },
        stopObservers: () => finished++,
        regions: noop,
        changed: noop,
        pauseReview: noop,
        seekReview: async () => {},
        flushReview: async () => {},
        activeRegion: () => null,
        budget: () => 16,
        navigationChanged: noop,
        guard: () => () => true,
        notice: noop,
        error: (error) => {
            throw error;
        },
    });
    try {
        documentView.update({ autoPage: true });
        assert.equal(await workspace.finish('done'), 'advanced');
        assert.equal(source.page, 2);
        assert.deepEqual(session.stimulusEvents, [
            { page: 1, timeMs: 0 },
            { page: 2, timeMs: 500 },
        ]);
        await workspace.finish('done');
        assert.equal(finished, 1);
        replay = true;
        await workspace.activate(1);
        assert.equal(session.stimulusEvents.length, 2);
        assert.equal(transportView.snapshot.stepDisabled, true);
    } finally {
        delete globalThis.ResizeObserver;
    }
});

test('stimulus session serializes restoration with decoding and rejects a selection or project change before publication', async () => {
    const original = image('original'),
        other = image('other'),
        pending = image('pending');
    selectFlowSample(original);
    let active = null,
        stored = null,
        opens = 0,
        closed = 0,
        reopened = 0,
        wait = null;
    const element = video(),
        source = {
            kind: null,
            video: element,
            async open() {
                opens++;
                if (wait) await wait.promise;
                this.kind = 'image';
                return true;
            },
            stop() {
                this.kind = null;
                closed++;
            },
        };
    const stimulus = new StimulusLifecycle(source, {}, async () => {
        throw Error('unexpected document');
    });
    const playback = new SessionReviewTransport(
        element,
        reviewHost(() => active, {
            kind: () => source.kind,
            analysisOnly: () => !!active && !stored && !source.kind,
        }),
    );
    const workspace = new StimulusSession(stimulus, source, playback, {
        active: () => active,
        waitForStop: async () => {},
        cancelAnalysis: noop,
        stopObservers: noop,
        stopExploration: noop,
        stop: async () => {},
        closeDocument: () => stimulus.closeDocument(),
        begin: (name, kind) => {
            active = createSession(name, kind);
            if (kind === 'activity') clearFlowSample();
        },
        replace: (value, media) => {
            active = value;
            stored = media;
        },
        media: (blob) => {
            stored = blob;
        },
        publishSource: noop,
        restoreObjective: noop,
        regions: () => [],
        setRegions: noop,
        documentOpened: noop,
        hideSource: noop,
        notice: noop,
        reopened: () => reopened++,
        selectInspector: noop,
    });
    try {
        wait = deferred();
        const first = workspace.open(pending.blob, pending.name, true, pending);
        while (!opens) await Promise.resolve();
        await assert.rejects(workspace.open(other.blob, other.name), /opening/);
        selectFlowSample(other);
        wait.resolve();
        await assert.rejects(first, /source changed/);
        assert.equal(active, null);
        assert.equal(selectedFlowSample(), other);
        assert.equal(closed > 0, true);
        wait = null;
        const row = { ...createSession('Stored', 'image'), media: original.blob, duration: 1000 };
        await workspace.restore(row);
        assert.equal(active.id, row.id);
        assert.equal(reopened, 1);
        assert.equal(playback.replay, true);
        wait = deferred();
        const count = opens;
        const stale = workspace.open(pending.blob, pending.name);
        while (opens === count) await Promise.resolve();
        setProjectScope('00000000-0000-4000-8000-000000000001');
        wait.resolve();
        await assert.rejects(stale, /source changed/);
        assert.equal(active.id, row.id);
        assert.equal(selectedFlowSample(), null);
    } finally {
        setProjectScope(null);
        clearFlowSample();
    }
});
