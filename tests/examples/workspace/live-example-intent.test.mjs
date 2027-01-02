// tests/examples/workspace/live-example-intent.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
    parseProjectCatalogue,
    projectExecution,
    templateStartPage,
} from '../../../app/src/projects/template-catalogue.js';
import { contentPages as templateStartPages } from '../../../app/src/workspace/pages.js';
import {
    liveIntentKey,
    readLiveIntent,
    writeLiveIntent,
} from '../../../src/streaming/live-intent.ts';

const base = 'https://example.invalid/catalog/index.json';
test('run intent restores only validated, project- and tab-scoped local acquisition', () => {
    const values = new Map();
    const store = { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) };
    const scope = { userId: 'a', projectId: 'one' };
    const key = liveIntentKey(scope, 'live:1');
    writeLiveIntent(store, key, { source: 'camera', includeAudio: false, phase: 'exploring' });
    assert.deepEqual(readLiveIntent(store, key), {
        source: 'camera',
        includeAudio: false,
        phase: 'exploring',
    });
    assert.equal(
        readLiveIntent(store, liveIntentKey({ ...scope, projectId: 'two' }, 'live:1')),
        undefined,
    );
    assert.equal(readLiveIntent(store, liveIntentKey(scope, 'live:2')), undefined);
    writeLiveIntent(store, key, { source: 'camera', includeAudio: false, phase: 'disconnected' });
    assert.equal(readLiveIntent(store, key).phase, 'disconnected');
    values.set(key, JSON.stringify({ source: 'display', includeAudio: false, phase: 'exploring' }));
    assert.equal(readLiveIntent(store, key), undefined);
});
test('all bundled project entries declare execution independently of topical tags', () => {
    const raw = JSON.parse(
        readFileSync(new URL('../../../examples/projects/index.json', import.meta.url), 'utf8'),
    );
    const entries = parseProjectCatalogue(raw, base);
    assert.ok(entries.length > 40);
    assert.ok(entries.every((e) => ['browser', 'chelys', 'both'].includes(e.execution)));
    assert.ok(
        entries.every(
            (e) => !e.tags.some((t) => ['browser', 'chelys', 'offline', 'starter'].includes(t)),
        ),
    );
    assert.equal(entries.find((e) => e.id === 'rapier-project-starter').execution, 'both');
    assert.equal(projectExecution({ tags: ['offline'] }), 'browser');
    assert.equal(projectExecution({ tags: ['browser', 'chelys'] }), 'both');
    assert.equal(projectExecution({ tags: [] }), 'unspecified');
});

test('bundled examples declare their intended first workspace page', () => {
    const raw = JSON.parse(
        readFileSync(new URL('../../../examples/projects/index.json', import.meta.url), 'utf8'),
    );
    const entries = parseProjectCatalogue(raw, base);
    assert.ok(raw.templates.every((entry) => templateStartPages.includes(entry.startPage)));
    assert.equal(entries.find((entry) => entry.id === 'browser-python-starter').startPage, 'ide');
    assert.equal(
        entries.find((entry) => entry.id === 'xcos-signal-filter-octave').startPage,
        'flows',
    );
    assert.equal(
        entries.find((entry) => entry.id === 'living-maze-3d-starter').startPage,
        'explore',
    );
    assert.equal(entries.find((entry) => entry.id === 'evaluation-digits').startPage, 'evaluation');
    assert.ok(!entries.some((entry) => entry.id === 'cartpole-starter'));
    assert.equal(templateStartPage('settings', ['ide']), 'ide');
    assert.equal(templateStartPage('custom-report'), 'custom-report');
    assert.equal(templateStartPage(undefined, []), 'explore');
});

test('each project has illustrated instructions for a registered workspace control', async () => {
    const { walkthroughTarget } = await import('../../../app/src/projects/walkthrough-targets.js');
    const index = new URL('../../../examples/projects/index.json', import.meta.url);
    const raw = JSON.parse(readFileSync(index, 'utf8'));
    const entries = parseProjectCatalogue(raw, base);
    for (const entry of entries) {
        const { id, screenshots } = entry;
        assert.ok(screenshots?.length >= 2, id);
        assert.equal(new Set(screenshots.map((shot) => shot.path)).size, screenshots.length, id);
        assert.ok(screenshots[0].target, id);
        for (const { path, caption, target } of screenshots) {
            assert.ok(path.startsWith(new URL('./', base).href) && caption.trim(), id);
            if (target) assert.ok(walkthroughTarget(target), `${id} · ${target}`);
        }
    }
});
