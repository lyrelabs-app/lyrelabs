// tests/integration/workspace/workspace-recipes.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    initializeWorkspaceRecipe,
    navigationFor,
    readWorkspaceRecipe,
    saveWorkspaceRecipe,
    standaloneWorkspace,
    workspaceRecipe,
} from '../../../app/src/recipes/workspace.js';
import { expectedWorkspacePages } from '../../helpers/workspace-navigation-fixture.mjs';

const gazeWorkspaceRecipe = workspaceRecipe('gaze');

import { pages, pageTitle } from '../../../app/src/workspace/pages.js';
import {
    readConfig,
    sanitizeConfig,
    writeConfig,
} from '../../../app/src/workspace/state/properties.js';

const scope = (projectId = 'projectA', userId = 'userA') => ({ projectId, userId });
const memoryStorage = () => {
    const data = new Map();
    return {
        data,
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    };
};

test('all workspace preferences expose the same canonical routes and reject retired page IDs', () => {
    const gaze = navigationFor(gazeWorkspaceRecipe);
    const general = navigationFor(standaloneWorkspace);
    assert.deepEqual(general, gaze);
    assert.deepEqual(
        gaze.map((page) => page.id),
        expectedWorkspacePages(),
    );
    assert.equal(pageTitle('explore'), 'Explore');
    assert.equal(pageTitle('models'), 'Models');
    assert.ok(pages.includes('settings'));
    assert.equal(sanitizeConfig('properties', { page: 'samples' }).page, 'explore');
    const storage = memoryStorage();
    writeConfig(storage, 'properties', { page: 'metrics' });
    assert.equal(readConfig(storage, 'properties').page, 'explore');
});

test('workspace recipe preferences are versioned, account/project scoped and use the general default', () => {
    const storage = memoryStorage();
    assert.equal(readWorkspaceRecipe(storage, scope()), standaloneWorkspace);
    saveWorkspaceRecipe(storage, scope(), gazeWorkspaceRecipe);
    assert.equal(readWorkspaceRecipe(storage, scope()), gazeWorkspaceRecipe);
    assert.equal(readWorkspaceRecipe(storage, scope('projectB')), standaloneWorkspace);
    assert.equal(readWorkspaceRecipe(storage, scope('projectA', 'userB')), standaloneWorkspace);
    assert.equal(
        readWorkspaceRecipe(storage, { projectId: null, userId: null }),
        standaloneWorkspace,
    );
    assert.equal(workspaceRecipe('general', 1), undefined);
    assert.equal(workspaceRecipe('general', 2), undefined);
    assert.throws(
        () => saveWorkspaceRecipe(storage, scope(), { ...standaloneWorkspace, version: 2 }),
        /Unknown/,
    );
    const key = [...storage.data.keys()][0];
    storage.setItem(key, '{"id":"general","version":1}');
    assert.equal(readWorkspaceRecipe(storage, scope()), standaloneWorkspace);
    storage.setItem(key, 'broken JSON');
    assert.equal(readWorkspaceRecipe(storage, scope()), standaloneWorkspace);
    storage.setItem(key, '{"id":"general","version":2}');
    assert.equal(readWorkspaceRecipe(storage, scope()), standaloneWorkspace);
    assert.equal(
        readWorkspaceRecipe(
            {
                getItem() {
                    throw Error('Blocked');
                },
            },
            scope(),
        ),
        standaloneWorkspace,
    );
});

test('invalid workspace capabilities, versions and unavailable pages are rejected before runtime initialization', async () => {
    for (const recipe of [
        { ...gazeWorkspaceRecipe, capabilities: [{ id: 'unknown', version: 1 }] },
        { ...gazeWorkspaceRecipe, capabilities: [{ id: 'gaze.workspace', version: 2 }] },
        {
            ...gazeWorkspaceRecipe,
            capabilities: [
                ...gazeWorkspaceRecipe.capabilities,
                ...gazeWorkspaceRecipe.capabilities,
            ],
        },
        { ...gazeWorkspaceRecipe, pages: ['samples', 'samples'], home: 'samples' },
        { ...gazeWorkspaceRecipe, pages: ['samples'] },
    ]) {
        assert.throws(() => navigationFor(recipe), /workspace (?:capability|recipe)/i);
        await assert.rejects(initializeWorkspaceRecipe(recipe), /workspace (?:capability|recipe)/i);
    }
    await initializeWorkspaceRecipe({
        id: 'standalone',
        version: 1,
        name: 'Generic',
        home: 'explore',
        pages: ['explore', 'flows'],
        capabilities: [],
    });
});
