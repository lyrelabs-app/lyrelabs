// tests/unit/workspace/workspace-selection.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    nextInspectorTab,
    WorkspaceSelection,
    WorkspaceStatus,
} from '../../../app/src/workspace/state/workspace-selection.js';

test('workspace selections remain independent across navigation and reject invalid values', () => {
    const selection = new WorkspaceSelection();
    const changes = [];
    const unsubscribe = selection.subscribe((state, previous) => {
        changes.push({ state, previous });
    });

    selection.selectInspector('context');
    selection.selectContext('chat');
    selection.selectPage('settings');
    assert.equal(selection.workspacePage, 'explore');
    selection.selectPage('explore');
    assert.deepEqual(selection.snapshot, {
        page: 'explore',
        tab: 'context',
        contextTab: 'chat',
    });
    assert.equal(changes.length, 4);
    assert.equal(changes[0].previous.tab, 'models');
    assert.equal(changes[3].previous.page, 'settings');

    selection.selectPage(null);
    selection.selectInspector('unknown');
    selection.selectContext({});
    assert.equal(changes.length, 4);
    unsubscribe();
    selection.selectPage('models');
    assert.equal(selection.snapshot.page, 'models');
    assert.equal(changes.length, 4);
});

test('inspector keyboard navigation wraps and supports Home and End', () => {
    assert.equal(nextInspectorTab('context', 'ArrowRight'), 'models');
    assert.equal(nextInspectorTab('models', 'ArrowLeft'), 'context');
    assert.equal(nextInspectorTab('models', 'ArrowRight'), 'layers');
    assert.equal(nextInspectorTab('inspect', 'Home'), 'models');
    assert.equal(nextInspectorTab('layers', 'End'), 'context');
    assert.equal(nextInspectorTab('models', 'Tab'), undefined);
});

test('workspace status publishes immutable snapshots and skips redundant notifications', () => {
    const status = new WorkspaceStatus();
    const observed = [];
    const unsubscribe = status.subscribe((state) => observed.push(state));
    const initial = status.snapshot;
    status.update({ sourceName: 'Document.pdf', live: true });
    status.update({ sourceName: 'Document.pdf', live: true });
    status.update({ notice: 'Error', error: true });
    assert.equal(initial.sourceName, 'No stimulus');
    assert.equal(observed.length, 2);
    assert.equal(observed[0].notice, '');
    assert.equal(observed[1].error, true);
    assert.ok(Object.isFrozen(status.snapshot));
    unsubscribe();
    status.update({ notice: '', error: false });
    assert.equal(observed.length, 2);
});

test('routine notices expire and dismissible warnings persist', async () => {
    const status = new WorkspaceStatus(20);
    status.notify('Saved');
    assert.equal(status.snapshot.notice, 'Saved');
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(status.snapshot.notice, '');
    status.notify('Saved');
    status.notify('Missing original stimulus', false, true);
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(status.snapshot.notice, 'Missing original stimulus');
    status.dismissNotice();
    assert.equal(status.snapshot.notice, '');
    status.notify('Recording failed', true);
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(status.snapshot.error, true);
    status.dismissNotice();
    assert.equal(status.snapshot.error, false);
});

test('unsaved workspace guard can cancel navigation and approve discarding', async () => {
    const selection = new WorkspaceSelection();
    selection.selectPage('flows');
    let allow = false,
        confirmations = 0;
    const release = selection.guardPageLeave(async () => {
        confirmations++;
        return allow;
    });
    selection.selectPage('explore');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selection.snapshot.page, 'flows');
    allow = true;
    selection.selectPage('explore');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selection.snapshot.page, 'explore');
    assert.equal(confirmations, 2);
    release();
    assert.equal(selection.hasPageLeaveGuard, false);
});

test('page guard distinguishes internal navigation from leaving the laboratory', async () => {
    const selection = new WorkspaceSelection();
    selection.selectPage('flows');
    const destinations = [];
    selection.guardPageLeave(async (destination) => {
        destinations.push(destination);
        return destination !== undefined;
    });
    selection.selectPage('explore');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selection.snapshot.page, 'explore');
    let left = false;
    selection.leaveWorkspace(() => {
        left = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(left, false);
    assert.deepEqual(destinations, ['explore', undefined]);
});
