// tests/integration/simulation/native-orchestration.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ExtensionPageSource } from '../../../app/src/extension/page-source.js';
import { DocumentAttentionPass } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/document-pass.js';
import { PathTraversal } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/path-traversal.js';
import { executePrimaryStep } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/attention/primary-prediction.js';
import { createRun } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis.js';
import { AnalysisWorkspace } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/analysis-workspace.js';
import { SessionEvaluationWorkspace } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/evaluation-workspace.js';
import { reviewedFixation } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/fixation-timing.js';
import { createSession } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/lifecycle.js';
import { reviewClock } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review.js';
import { SessionReviewWorkspace } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/session/review-workspace.js';
import { analysisView } from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/analysis-state.js';
import {
    reviewCommands,
    reviewView,
} from '../../../app/src/recipes/packages/lyrelabs.attention-models/implementation/workspace/state/review-state.js';

const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return { resolve, promise };
};
const noop = () => {};

test('primary scientific step commits a page observation and respects budget and stale layout requests', async () => {
    const session = createSession('Page', 'pdf'),
        pass = new DocumentAttentionPass();
    let calls = 0,
        current = true;
    const input = {
        session,
        pass,
        canvas: { width: 100, height: 100 },
        source: null,
        page: 1,
        videoTime: 0,
        videoPaused: true,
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
                calls++;
                return { fixation: { x: 0.5, y: 0.5, duration: 200 }, latency: 0 };
            },
        },
        spec: { name: 'fixture', kind: 'saliency' },
        checksum: null,
        optionsFor: () => ({}),
        regions: [],
        sequence: new PathTraversal(),
        adaptive: false,
        clip: {},
        lastClipTime: null,
        audio: {},
        attachAudio: async () => false,
        automatic: true,
        budget: 1,
    };
    const result = await executePrimaryStep(input);
    assert.equal(result.kind, 'sample');
    assert.equal(session.events.length, 1);
    assert.equal(session.events[0].page, 1);
    assert.equal(pass.fixations, 1);
    assert.equal((await executePrimaryStep(input)).kind, 'complete');
    assert.equal(calls, 1);
    const fresh = new DocumentAttentionPass();
    const stale = await executePrimaryStep({
        ...input,
        pass: fresh,
        layout: async () => {
            current = false;
            return { response: { regions: [] }, model: { name: 'layout' }, options: {} };
        },
    });
    assert.equal(stale.kind, 'stale');
    assert.equal(fresh.layout, null);
    assert.equal(session.events.length, 1);
});

test('detached analysis owns workers, commits only to its original session and disposes workers on replacement', async () => {
    globalThis.document = { createElement: () => ({ width: 100, height: 100 }) };
    const first = createSession('Page', 'pdf');
    first.duration = 1000;
    let active = first,
        disposed = 0,
        documentDisposed = 0,
        mode,
        replace = false;
    const blob = new Blob(['pdf'], { type: 'application/pdf' });
    const host = {
        source: () => ({ target: active, kind: 'pdf', blob, canAnalyze: true, canObserve: false }),
        snapshot: () => structuredClone(active),
        duration: () => 1000,
        objective: () => '',
        choices: async () => [],
        createJob: async (_key, _kind, _obj, runId) => ({
            run: createRun({ name: 'fixture', kind: 'next-fixation', runId }),
            infer: async () => {
                if (replace) active = createSession('Other', 'pdf');
                return { fixation: { x: 0.4, y: 0.5, duration: 250 } };
            },
            backend: () => 'CPU',
            dispose: () => disposed++,
        }),
        openDocument: async () => ({ render: async () => {}, dispose: () => documentDisposed++ }),
        sample: async () => null,
        beforeOffline: noop,
        panelClosed: noop,
        changed: noop,
        resultsChanged: (value) => {
            mode = value;
        },
        error: (error) => {
            throw error;
        },
    };
    const workspace = new AnalysisWorkspace(host);
    analysisView.update({
        choices: [{ id: 'baseline', name: 'Baseline', compatible: true }],
        selected: ['baseline'],
    });
    try {
        await workspace.runOffline();
        assert.equal(mode, 'offline');
        assert.ok(first.events.length > 0);
        const count = first.events.length;
        replace = true;
        await workspace.runOffline();
        assert.equal(first.events.length, count);
        assert.equal(active.events.length, 0);
        assert.equal(disposed, 2);
        assert.equal(documentDisposed, 2);
        assert.equal(workspace.busy, false);
    } finally {
        delete globalThis.document;
    }
});

test('measured track import rejects a replaced session and allows a clean retry', async () => {
    const first = createSession('Image', 'image');
    first.duration = 1000;
    const next = createSession('Other', 'image');
    next.duration = 1000;
    let active = first,
        imported = 0;
    const workspace = new SessionEvaluationWorkspace({
        active: () => active,
        snapshot: () => structuredClone(active),
        canImport: () => true,
        blocked: () => false,
        imported: () => imported++,
        error: noop,
    });
    const read = deferred();
    const csv = 'timestamp,x,y,duration\n100,.4,.5,50';
    const pending = workspace.import({
        name: 'gaze.csv',
        size: csv.length,
        text: () => read.promise,
    });
    await workspace.import({
        name: 'duplicate.csv',
        size: csv.length,
        text: () => assert.fail('Duplicate read'),
    });
    active = next;
    read.resolve(csv);
    await assert.rejects(pending, /Stimulus changed/);
    assert.equal(first.events.length, 0);
    assert.equal(next.events.length, 0);
    await workspace.import({ name: 'gaze.csv', size: csv.length, text: async () => csv });
    assert.equal(imported, 1);
    assert.equal(next.events.length, 1);
    assert.equal(next.tracks[0].kind, 'measured');
});

test('review command owner keeps observations immutable and clears history at source reset', () => {
    const active = createSession('Image', 'image');
    active.duration = 1000;
    active.events.push({
        id: 'fix',
        x: 0.4,
        y: 0.5,
        timestamp: 100,
        duration: 100,
        source: 'simulated',
    });
    let changed = 0;
    const review = new SessionReviewWorkspace({
        active: () => active,
        clock: () => reviewClock(active),
        time: () => 100,
        selected: () => 0,
        canEdit: () => true,
        seek: async () => {},
        visit: async () => {},
        changed: () => changed++,
        error: noop,
    });
    review.install();
    review.lanes();
    reviewCommands.translate({ index: 0 }, 0.1, 0.1);
    assert.equal(active.events[0].x, 0.4);
    assert.equal(reviewedFixation(active, active.events[0]).x, 0.5);
    assert.equal(reviewView.snapshot.canUndoTiming, true);
    reviewCommands.timingHistory('undo');
    assert.equal(reviewedFixation(active, active.events[0]).x, 0.4);
    reviewCommands.timingHistory('redo');
    assert.equal(reviewedFixation(active, active.events[0]).x, 0.5);
    review.clearHistory();
    assert.equal(reviewView.snapshot.canUndoTiming, false);
    assert.equal(changed, 3);
});

test('extension source validates document identity, ignores stale refreshes and serializes overlay clearing', async () => {
    const frame = {
        tabId: 2,
        url: 'https://example.com',
        documentId: 'a',
        title: 'Page',
        viewport: { width: 100, height: 100, x: 0, y: 0 },
        regions: [],
        image: 'first',
    };
    let reply = frame;
    const calls = [],
        overlay = deferred(),
        entered = deferred();
    const source = new ExtensionPageSource(
        async (message) => {
            calls.push(message);
            if (message.type === 'live-overlay' && !message.clear) {
                entered.resolve();
                await overlay.promise;
                return {};
            }
            if (message.type === 'live-overlay') return {};
            return reply;
        },
        async (value) => new Blob([value]),
    );
    source.activate((await source.capture(2, () => true)).snapshot);
    assert.equal((await source.refresh(() => true)).kind, 'same');
    reply = { ...frame, image: 'second' };
    assert.equal((await source.refresh(() => false)).kind, 'stale');
    assert.equal((await source.refresh(() => true)).kind, 'frame');
    const drawing = source.overlay([{ kind: 'point', points: [[0.3, 0.4]] }], () => true);
    await entered.promise;
    source.clearOverlay();
    overlay.resolve();
    await drawing;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.at(-1).clear, true);
    reply = { ...frame, documentId: 'b' };
    await assert.rejects(
        source.refresh(() => true),
        /reloaded/,
    );
    assert.equal(source.active, null);
});
