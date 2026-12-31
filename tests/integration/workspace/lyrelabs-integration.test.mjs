// tests/integration/workspace/lyrelabs-integration.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { modelStarter } from '../../../app/src/models/starters.js';
import {
    initializeWorkspaceRecipe,
    navigationFor,
    sameWorkspaceCapabilities,
    standaloneWorkspace,
    workspaceRecipe,
} from '../../../app/src/recipes/workspace.js';
import { expectedWorkspacePages } from '../../helpers/workspace-navigation-fixture.mjs';

const gazeWorkspaceRecipe = workspaceRecipe('gaze');

import { comparePredictions } from '../../../app/src/evaluation/generic.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { verifySavedGraph } from '../../../app/src/models/binding.js';
import { prepareModel } from '../../../app/src/models/definition.js';
import { instantiateTemplate } from '../../../app/src/projects/templates.js';
import { dialogs } from '../../../app/src/services/dialogs.js';
import { createAnnotationSession } from '../../../app/src/session/annotation.js';
import { annotationWorkspace } from '../../../app/src/session/annotation-workspace.js';
import {
    presentSession,
    publishSessionSnapshot,
    remoteOperation,
    sessionOperationScope,
} from '../../../app/src/session/library-operations.js';
import { initializeSharedWorkspace } from '../../../app/src/workspace/shared.js';
import { readConfig, writeConfig } from '../../../app/src/workspace/state/properties.js';
import { remoteSessionsView } from '../../../app/src/workspace/state/remote-sessions.js';
import { sessionLibraryCommands } from '../../../app/src/workspace/state/session-library.js';
import { settingsCommands, settingsView } from '../../../app/src/workspace/state/settings-state.js';
import { WorkspaceHistory } from '../../../app/src/workspace/state/workspace-history.js';
import {
    WorkspaceSelection,
    workspaceSelection,
    workspaceStatus,
} from '../../../app/src/workspace/state/workspace-selection.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const resetRemote = () => {
    remoteSessionsView.update({ storage: null, rows: [], busy: false, status: '' });
    workspaceStatus.dismissNotice();
};

test('standalone layout initializes without browser DOM or gaze controller and rejects hidden routes', async () => {
    assert.equal(
        standaloneWorkspace.capabilities.some((c) => c.id === 'gaze.workspace'),
        false,
    );
    assert.equal(
        gazeWorkspaceRecipe.capabilities.some((c) => c.id === 'gaze.workspace'),
        true,
    );
    assert.equal(sameWorkspaceCapabilities(gazeWorkspaceRecipe, standaloneWorkspace), false);
    assert.equal(instantiateTemplate('standalone').workspace.id, standaloneWorkspace.id);
    await initializeWorkspaceRecipe(standaloneWorkspace);
    assert.deepEqual(
        navigationFor(standaloneWorkspace).map((page) => page.id),
        expectedWorkspacePages(),
    );
    const selection = new WorkspaceSelection();
    selection.restrictPages(standaloneWorkspace.pages, standaloneWorkspace.home);
    assert.equal(selection.workspacePage, 'explore');
    selection.selectPage('explore');
    assert.equal(selection.workspacePage, 'explore');
    selection.selectPage('evaluation');
    selection.selectPage('settings');
    assert.equal(selection.workspacePage, 'evaluation');
    const history = {
        state: {
            lyrelabsWorkspace: {
                route: 'r',
                trail: 'old',
                position: 2,
                page: 'explore',
                tab: 'models',
                contextTab: 'activity',
            },
        },
        replaceState(state) {
            this.state = state;
        },
        pushState(state) {
            this.state = state;
        },
        back() {},
    };
    const navigation = new WorkspaceHistory(selection);
    navigation.start(history, 'r', { page: 'explore', tab: 'models', contextTab: 'activity' });
    assert.equal(selection.workspacePage, 'explore');
    assert.equal(navigation.canBack, true);
    navigation.stop();
});

test('shared workspace persists navigation and theme without replacing saved attention state', () => {
    const data = new Map();
    const previousStorage = globalThis.localStorage,
        previousDocument = globalThis.document;
    const classes = new Set();
    globalThis.localStorage = {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    };
    globalThis.document = {
        documentElement: {
            dataset: {},
            querySelector: () => null,
            classList: { toggle: (key, value) => (value ? classes.add(key) : classes.delete(key)) },
        },
    };
    const before = { ...sessionLibraryCommands },
        imported = sessionLibraryCommands.import;
    let cleanup;
    try {
        writeConfig(localStorage, 'properties', {
            page: 'explore',
            recipeProperties: {
                'lyrelabs.attention-models': { sessionId: 'stored-session', zoom: 2 },
            },
        });
        writeConfig(localStorage, 'settings', { theme: 'dark', backend: 'webgpu' });
        workspaceSelection.restrictPages(standaloneWorkspace.pages, standaloneWorkspace.home);
        cleanup = initializeSharedWorkspace();
        workspaceSelection.selectPage('evaluation');
        assert.equal(readConfig(localStorage, 'properties').page, 'evaluation');
        assert.equal(
            readConfig(localStorage, 'properties').recipeProperties['lyrelabs.attention-models']
                .sessionId,
            'stored-session',
        );
        assert.equal(
            readConfig(localStorage, 'properties').recipeProperties['lyrelabs.attention-models']
                .zoom,
            2,
        );
        settingsCommands.theme();
        assert.equal(readConfig(localStorage, 'settings').theme, 'light');
        assert.equal(readConfig(localStorage, 'settings').backend, 'webgpu');
        assert.equal(settingsView.snapshot.theme, 'light');
        assert.ok(classes.has('light'));
        assert.notEqual(sessionLibraryCommands.open, before.open);
        assert.notEqual(sessionLibraryCommands.import, imported);
    } finally {
        cleanup?.();
        workspaceSelection.restrictPages(gazeWorkspaceRecipe.pages, 'explore');
        workspaceSelection.selectPage('explore');
        globalThis.localStorage = previousStorage;
        globalThis.document = previousDocument;
    }
});

test('annotation presentation does not require a gaze replay adapter', async () => {
    const config = {
        version: 1,
        id: 'dataset',
        name: 'Sample',
        targetCount: 1,
        quotas: [{ modality: 'text', source: 'local', count: 1 }],
    };
    const record = { id: 'record', modality: 'text', source: 'local', assets: [], fields: {} };
    const row = createAnnotationSession(config, record, null);
    const calls = 0;
    try {
        assert.equal(await presentSession(row), true);
        assert.equal(calls, 0);
        assert.equal(annotationWorkspace.snapshot.opened.row.id, row.id);
        await assert.rejects(
            presentSession({ ...row, kind: 'activity', annotation: undefined }),
            /No installed recipe/,
        );
        assert.equal(calls, 0);
    } finally {
        annotationWorkspace.update({ opened: null, busy: false });
    }
});

test('remote session publication respects confirmation, original revision and connection replacement', async () => {
    const row = { id: 'session' },
        stored = { metadata: { id: row.id }, revision: 'existing' };
    const calls = [];
    const storage = {
        async list() {
            return [stored];
        },
        async save(value, revision) {
            calls.push([value.id, revision]);
            return { ...stored, revision: 'new' };
        },
    };
    remoteSessionsView.update({ storage });
    try {
        const cancel = publishSessionSnapshot(storage, row);
        await tick();
        dialogs.settle(dialogs.snapshot.id, false);
        assert.equal(await cancel, undefined);
        assert.deepEqual(calls, []);
        const accept = publishSessionSnapshot(storage, row);
        await tick();
        dialogs.settle(dialogs.snapshot.id, true);
        assert.equal((await accept).revision, 'new');
        assert.deepEqual(calls, [['session', 'existing']]);
        await publishSessionSnapshot(storage, row, 'opened-revision');
        assert.deepEqual(calls.at(-1), ['session', 'opened-revision']);
        const stale = publishSessionSnapshot(storage, row);
        await tick();
        remoteSessionsView.update({ storage: null });
        dialogs.settle(dialogs.snapshot.id, true);
        await assert.rejects(stale, /selection changed/);
        assert.equal(calls.length, 2);
    } finally {
        resetRemote();
    }
});

test('session operations reject account changes before committing snapshots', async () => {
    const old = globalThis.localStorage;
    let user = 'first';
    globalThis.localStorage = {
        getItem: (key) => (key === 'lyrelabs-current-user' ? user : null),
    };
    const row = { id: 'session' },
        stored = { metadata: { id: row.id }, revision: 'existing' };
    const storage = {
        async list() {
            return [stored];
        },
        async save() {
            assert.fail('cross-account write');
        },
    };
    remoteSessionsView.update({ storage });
    try {
        const scope = sessionOperationScope();
        const pending = publishSessionSnapshot(storage, row, undefined, scope);
        await tick();
        user = 'second';
        dialogs.settle(dialogs.snapshot.id, true);
        await assert.rejects(pending, /Account or project changed/);
        assert.equal(scope.current(), false);
        await assert.rejects(scope.save(row), /Account or project changed/);
    } finally {
        globalThis.localStorage = old;
        resetRemote();
    }
});

test('remote refresh does not replace the rows or busy status of a newer connection', async () => {
    let release;
    const storage = {
        list: () =>
            new Promise((resolve) => {
                release = resolve;
            }),
    };
    remoteSessionsView.update({ storage, busy: false });
    try {
        const pending = remoteOperation(async () => {});
        await tick();
        const next = {
            async list() {
                return [];
            },
        };
        remoteSessionsView.update({
            storage: next,
            busy: true,
            rows: ['new'],
            status: 'new connection',
        });
        release(['old']);
        await pending;
        assert.deepEqual(remoteSessionsView.snapshot.rows, ['new']);
        assert.equal(remoteSessionsView.snapshot.busy, true);
        assert.equal(remoteSessionsView.snapshot.status, 'new connection');
    } finally {
        resetRemote();
    }
});

test('saved graph binding checks the stored weights before allowing reuse', async () => {
    const model = await prepareModel(
        JSON.stringify(modelStarter('tensor')),
        createNodeRegistry(),
        new File(['graph'], 'model.onnx'),
    );
    assert.equal(await verifySavedGraph(model), model.graph);
    await assert.rejects(verifySavedGraph({ ...model, graph: new Blob(['wrong']) }), /checksum/);
    await assert.rejects(verifySavedGraph({ ...model, graph: undefined }), /unavailable/);
});

test('general evaluation compares multiple predictions against the same reference and rejects unaligned inputs', () => {
    const report = comparePredictions('numeric', '[1,2,3]', [
        { name: 'A', values: '[1,3,1]' },
        { name: '', values: '[1,2,3]' },
    ]);
    assert.equal(report[0].metrics.mae, 1);
    assert.equal(report[1].name, 'Model 2');
    assert.equal(report[1].metrics.rmse, 0);
    assert.throws(
        () => comparePredictions('classification', '["A","B"]', [{ name: 'A', values: '["A"]' }]),
        /aligned/,
    );
    assert.throws(() => comparePredictions('numeric', '[1]', []), /one to eight/);
});
