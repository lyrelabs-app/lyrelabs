// tests/integration/workspace/navigation-dialogs.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { DialogQueue } from '../../../app/src/services/dialogs.js';
import { registerModal, topModal } from '../../../app/src/services/modal-stack.js';
import { WorkspaceHistory } from '../../../app/src/workspace/state/workspace-history.js';
import { WorkspaceSelection } from '../../../app/src/workspace/state/workspace-selection.js';

class History {
    entries = [null];
    index = 0;
    get state() {
        return this.entries[this.index];
    }
    pushState(state) {
        this.entries.splice(++this.index, Infinity, structuredClone(state));
    }
    replaceState(state) {
        this.entries[this.index] = structuredClone(state);
    }
    back() {
        this.index = Math.max(0, this.index - 1);
    }
    forward() {
        this.index = Math.min(this.entries.length - 1, this.index + 1);
    }
}
const fallback = { page: 'explore', tab: 'models', contextTab: 'activity' };

test('workspace page history restores actual visits, excludes settings and coalesces inspector changes', () => {
    const selection = new WorkspaceSelection();
    const nav = new WorkspaceHistory(selection);
    const history = new History();
    const restore = nav.start(history, '/#yjs:project', fallback);
    assert.equal(nav.canBack, false);
    selection.selectPage('sessions');
    selection.selectPage('models');
    selection.selectPage('settings');
    selection.selectPage('models');
    selection.selectInspector('context');
    selection.selectContext('chat');
    selection.selectPage('explore');
    selection.selectPage('explore');
    assert.equal(history.entries.length, 4);
    nav.back(history);
    assert.equal(restore(history.state), true);
    assert.equal(selection.workspacePage, 'models');
    assert.equal(selection.snapshot.tab, 'context');
    assert.equal(selection.snapshot.contextTab, 'chat');
    history.back();
    restore(history.state);
    assert.equal(selection.workspacePage, 'sessions');
    history.forward();
    restore(history.state);
    assert.equal(selection.workspacePage, 'models');
    selection.selectPage('plugins');
    assert.equal(history.entries.length, 4);
    assert.equal(history.state.lyrelabsWorkspace.page, 'plugins');
    nav.stop();
});

test('reload restores the browser history entry in preference to account defaults, without duplicating visits', () => {
    const history = new History(),
        selection = new WorkspaceSelection(),
        nav = new WorkspaceHistory(selection);
    nav.start(history, '/#yjs:project', fallback);
    selection.selectPage('plugins');
    selection.selectPage('evaluation');
    history.back();
    assert.equal(nav.returnDistance(history.state, '/#yjs:project'), 1);
    nav.stop();
    const reopened = new WorkspaceSelection(),
        restored = new WorkspaceHistory(reopened);
    restored.start(history, '/#yjs:project', { ...fallback, page: 'models' });
    assert.equal(reopened.workspacePage, 'plugins');
    assert.equal(history.entries.length, 3);
    assert.equal(restored.canBack, true);
    restored.stop();
    const other = new WorkspaceHistory(reopened);
    other.start(history, '/#yjs:other', fallback);
    assert.equal(reopened.workspacePage, 'explore');
    assert.equal(other.canBack, false);
});

test('queued confirmations resolve only on the matching modal action and cancellation never confirms', async () => {
    const queue = new DialogQueue(),
        notified = [];
    const unsubscribe = queue.subscribe(() => notified.push(queue.snapshot?.message));
    const first = queue.request('Delete record?');
    const id = queue.snapshot.id;
    const second = queue.request('Send context?');
    assert.equal(queue.snapshot.destructive, true);
    assert.equal(queue.snapshot.action, 'Delete');
    queue.settle(id + 1, true);
    assert.equal(queue.snapshot.id, id);
    queue.settle(id, false);
    assert.equal(await first, false);
    assert.equal(queue.snapshot.action, 'Send');
    queue.settle(id, true);
    assert.equal(queue.snapshot.message, 'Send context?');
    queue.settle(queue.snapshot.id, true);
    assert.equal(await second, true);
    assert.equal(queue.snapshot, null);
    assert.deepEqual(notified, ['Delete record?', 'Send context?', undefined]);
    unsubscribe();
});

test('modal stack closes only the top connected and open dialog', () => {
    const first = { open: true, isConnected: true },
        second = { open: true, isConnected: true };
    const closed = [];
    const removeFirst = registerModal(first, () => closed.push('first'));
    const removeSecond = registerModal(second, () => closed.push('second'));
    topModal().close();
    assert.deepEqual(closed, ['second']);
    second.open = false;
    topModal().close();
    assert.deepEqual(closed, ['second', 'first']);
    removeSecond();
    removeFirst();
    assert.equal(topModal(), undefined);
});

test('application uses one modal and menu implementation, with no native confirm/alert/prompt calls', () => {
    function files(dir) {
        return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
            e.isDirectory()
                ? files(join(dir, e.name))
                : /\.tsx?$/.test(e.name)
                  ? [join(dir, e.name)]
                  : [],
        );
    }
    for (const file of files('src')) {
        const source = readFileSync(file, 'utf8');
        assert.doesNotMatch(
            source,
            /(?<![\w.])(?:window\.|globalThis\.)?(?:confirm|alert|prompt)\s*\(/,
            file,
        );
        // A timed study can present a participant dialog inside its own task.
        if (file.endsWith('/lyrelabs.simulation/temporal-form-surface.ts')) {
            assert.match(
                source,
                /notice\.isConnected && !mode\.signal\?\.aborted\) notice\.showModal/,
            );
        } else if (file !== 'src/components/common/Modal.tsx')
            assert.doesNotMatch(source, /<dialog\b|\.showModal\s*\(/, file);
        if (file !== 'src/components/common/ToolbarMenu.tsx')
            assert.doesNotMatch(
                source,
                /<details\s+className="[^"\n]*(?:toolbar-menu|model-more|catalogue-menu|account-menu)/,
                file,
            );
    }
});

test('Flows participates in existing page history and persisted workspace settings', async () => {
    const { sanitizeConfig } = await import('../../../app/src/workspace/state/properties.js');
    const selection = new WorkspaceSelection(),
        nav = new WorkspaceHistory(selection),
        history = new History();
    const restore = nav.start(history, '/#yjs:project', fallback);
    selection.selectPage('flows');
    selection.selectPage('sessions');
    nav.back(history);
    assert.equal(restore(history.state), true);
    assert.equal(selection.workspacePage, 'flows');
    assert.equal(sanitizeConfig('properties', { page: 'flows' }).page, 'flows');
    nav.stop();
});

test('datasets is a first-class history entry and restores independently of plugins', () => {
    const selection = new WorkspaceSelection(),
        nav = new WorkspaceHistory(selection),
        history = new History();
    const restore = nav.start(history, '/#local', fallback);
    selection.selectPage('plugins');
    selection.selectPage('datasets');
    selection.selectPage('flows');
    history.back();
    restore(history.state);
    assert.equal(selection.workspacePage, 'datasets');
    history.back();
    restore(history.state);
    assert.equal(selection.workspacePage, 'plugins');
    history.forward();
    restore(history.state);
    assert.equal(selection.workspacePage, 'datasets');
    nav.stop();
});

test('retired routes are ignored without creating a history entry', () => {
    const selection = new WorkspaceSelection(),
        nav = new WorkspaceHistory(selection),
        history = new History();
    const restore = nav.start(history, '/#local', fallback);
    selection.selectInspector('layers');
    selection.selectPage('samples');
    selection.selectPage('metrics');
    assert.equal(history.entries.length, 1);
    assert.equal(selection.workspacePage, 'explore');
    selection.selectPage('flows');
    history.back();
    restore(history.state);
    assert.equal(selection.workspacePage, 'explore');
    assert.equal(selection.snapshot.tab, 'layers');
    nav.stop();
});

test('close confirmation is opt-in for removal controls, not modal dismissal', () => {
    const read = (file) => readFileSync(`src/components/${file}`, 'utf8');
    assert.match(read('common/IconButton.tsx'), /confirmClose = false/);
    assert.doesNotMatch(read('common/Modal.tsx'), /confirmClose/);
    assert.doesNotMatch(read('common/DialogHost.tsx'), /confirmClose/);
    for (const [file, label] of [
        ['viewer/ResizableViewports.tsx', 'Remove view'],
        ['evaluation/MetricChart.tsx', 'Remove chart'],
        ['flows/FlowPage.tsx', 'Clear sample'],
        ['samples/SampleModels.tsx', 'Remove workflow'],
        ['samples/SampleModels.tsx', 'Remove unavailable model'],
    ]) {
        const pattern = new RegExp(
            `icon="close"\\s+confirmClose\\s+label=\\{uiText\\('${label}'\\)\\}`,
        );
        assert.match(read(file), pattern, file);
    }
    assert.doesNotMatch(read('flows/FlowInspector.tsx'), /confirmClose/);
    assert.doesNotMatch(read('app/WorkspaceStatus.tsx'), /confirmClose/);
});

test('dataset views occupy individual history entries and preserve their parent visit', () => {
    const selection = new WorkspaceSelection();
    const nav = new WorkspaceHistory(selection);
    const history = new History();
    const restore = nav.start(history, '/#local', fallback);
    selection.selectPage('datasets');
    selection.selectView('datasets', 'schema');
    selection.selectView('datasets', 'host:["schema","service","alias"]');
    selection.selectPage('models');
    assert.equal(history.entries.length, 5);
    history.back();
    assert(restore(history.state));
    assert.equal(selection.snapshot.page, 'datasets');
    assert.equal(selection.snapshot.view, 'host:["schema","service","alias"]');
    nav.returnToView(history, 'datasets', 'schema');
    assert(restore(history.state));
    assert.equal(selection.snapshot.view, 'schema');
    nav.returnToView(history, 'datasets');
    assert(restore(history.state));
    assert.equal(selection.snapshot.page, 'datasets');
    assert.equal(selection.snapshot.view, undefined);
    history.back();
    assert(restore(history.state));
    assert.equal(selection.snapshot.page, 'explore');
    history.forward();
    restore(history.state);
    history.forward();
    restore(history.state);
    assert.equal(selection.snapshot.view, 'schema');
    assert.equal(history.entries.length, 5);
    nav.stop();
});

test('workspace view history retains page views across settings and inspector changes', () => {
    const selection = new WorkspaceSelection();
    const nav = new WorkspaceHistory(selection);
    const history = new History();
    const restore = nav.start(history, '/#local', fallback);
    selection.selectPage('datasets');
    selection.selectView('datasets', 'schema:digits');
    selection.openSettings('general');
    selection.selectPage('datasets');
    selection.selectInspector('layers');
    assert.equal(history.entries.length, 3);
    assert.equal(selection.snapshot.view, 'schema:digits');
    selection.selectPage('models');
    selection.selectPage('datasets');
    assert.equal(selection.snapshot.view, 'schema:digits');
    nav.returnToView(history, 'datasets');
    assert.equal(selection.snapshot.view, undefined);
    assert.equal(history.entries.length, 6);
    history.back();
    assert(restore(history.state));
    assert.equal(selection.snapshot.view, 'schema:digits');
    nav.stop();
});

test('page-scoped view guard supports cancellation and does not intercept unrelated pages', async () => {
    const selection = new WorkspaceSelection();
    selection.selectPage('datasets');
    selection.selectView('datasets', 'schema');
    let approved = false;
    let calls = 0;
    const release = selection.guardViewLeave('datasets', () => {
        calls++;
        return approved;
    });
    selection.selectView('datasets');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selection.snapshot.view, 'schema');
    selection.selectPage('models');
    assert.equal(selection.snapshot.page, 'models');
    assert.equal(selection.hasPageLeaveGuard, false);
    selection.selectPage('datasets');
    approved = true;
    selection.selectView('datasets');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selection.snapshot.view, undefined);
    assert.equal(calls, 2);
    release();
});

test('measured header actions keep their modal in a stable host outside moving slots', () => {
    const modal = readFileSync('src/components/common/Modal.tsx', 'utf8');
    const styles = readFileSync('src/styles/shared/modals.css', 'utf8');
    assert.match(modal, /createPortal\(dialog, document\.body\)/);
    assert.match(modal, /useContext\(PageActivityContext\)/);
    assert.match(
        styles,
        /\.app-modal\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*margin:\s*auto;/,
    );
    assert.match(styles, /\.app-modal\s*\{[^}]*white-space:\s*normal;/);
});

test('contextual section headings share one centred SVG glyph rather than a rotated border', () => {
    const summary = readFileSync('src/components/common/SectionSummary.tsx', 'utf8');
    const styles = readFileSync('src/styles/shared/context-help.css', 'utf8');
    const login = readFileSync('src/components/auth/Login.tsx', 'utf8');
    assert.match(summary, /<Icon name="chevron-down" className="section-summary-chevron"\s*\/>/);
    assert.match(styles, /\.section-summary\s*\{[^}]*align-items:\s*center;/);
    assert.doesNotMatch(styles, /\.section-summary::before/);
    assert.match(
        login,
        /<SectionSummary>[\s\S]*?Chelys connection options[\s\S]*?<InfoTooltip[\s\S]*?<\/SectionSummary>/,
    );
});
