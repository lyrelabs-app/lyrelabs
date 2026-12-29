// tests/integration/platform/application-settings.test.mjs

import { readPluginSetting, registry } from '../../../app/src/plugin-host/catalogue.js';
import { validPluginSetting } from '../../../app/src/plugin-host/contracts.js';
import {
    withWorkspaceLink,
    workspaceHash,
} from '../../../app/src/workspace/state/workspace-link.js';

const validDatasetSetting = (key, value) =>
    validPluginSetting(
        registry
            .list()
            .find((p) => p.id === 'datasets')
            .settings.find((s) => s.id === key),
        value,
    );

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { config } from '../../../app/src/config.js';
import {
    preferenceDefaults,
    readPreference,
    storageWarning,
    validPreference,
} from '../../../app/src/settings/preferences.js';

function memory(entries = {}) {
    const keys = new Map(Object.entries(entries));
    return {
        getItem: (key) => keys.get(key) ?? null,
        setItem: (key, value) => keys.set(key, value),
    };
}
const accountKey = (id) => `texlyre-user-${id}-settings`;

test('application preferences use generated root defaults and account-specific settings', () => {
    assert.deepEqual(preferenceDefaults, config.userdata.default.accountSettings);
    const storage = memory({
        'lyrelabs-current-user': 'a',
        [accountKey('a')]: JSON.stringify({
            'plugin.datasets.record-page-size': 48,
            'plugin.datasets.record-view': 'grid',
            'offline-force-collab-offline': true,
        }),
        [accountKey('b')]: JSON.stringify({ 'plugin.datasets.record-page-size': 12 }),
        'texlyre-settings': JSON.stringify({ 'plugin.datasets.record-page-size': 96 }),
    });
    assert.equal(readPluginSetting('datasets', 'record-page-size', storage), 48);
    assert.equal(readPluginSetting('datasets', 'record-view', storage), 'grid');
    assert.equal(readPreference('offline-force-collab-offline', storage), true);
    assert.equal(readPluginSetting('datasets', 'record-page-size', storage, 'b'), 12);
    assert.equal(readPluginSetting('datasets', 'record-page-size', storage, null), 96);
    assert.equal(readPluginSetting('datasets', 'record-view', storage, 'b'), 'table');
});

test('malformed preferences and out-of-range values fall back to safe defaults', () => {
    const storage = memory({
        'lyrelabs-current-user': 'a',
        [accountKey('a')]: JSON.stringify({
            'plugin.datasets.record-page-size': -1,
            'plugin.datasets.record-view': 'invalid',
            'plugin.datasets.semantic-threshold': '0.5',
            'lyrelabs-storage-auto-reconnect': 'false',
        }),
    });
    assert.equal(readPluginSetting('datasets', 'record-page-size', storage), 24);
    assert.equal(readPluginSetting('datasets', 'record-view', storage), 'table');
    assert.equal(readPluginSetting('datasets', 'semantic-threshold', storage), 0.9);
    assert.equal(readPreference('lyrelabs-storage-auto-reconnect', storage), true);
    storage.setItem(accountKey('a'), 'malformed');
    assert.equal(readPreference('lyrelabs-storage-refresh-interval', storage), 30);
    assert.ok(!validPreference('lyrelabs-storage-refresh-interval', 0));
    assert.ok(!validDatasetSetting('record-page-size', 6.3));
    assert.ok(!validDatasetSetting('image-distance', 65));
    assert.ok(validDatasetSetting('image-distance', 0));
    assert.ok(validDatasetSetting('semantic-threshold', 1));
    assert.ok(!validDatasetSetting('semantic-threshold', NaN));
});

test('quota warnings use independent percentage and free-space thresholds', () => {
    const mib = 1024 ** 2;
    assert.equal(
        storageWarning({ usage: 9000 * mib, quota: 10000 * mib, remaining: 1000 * mib }, 85, 200),
        true,
    );
    assert.equal(
        storageWarning({ usage: 100 * mib, quota: 250 * mib, remaining: 150 * mib }, 85, 200),
        true,
    );
    assert.equal(
        storageWarning({ usage: 100 * mib, quota: 1000 * mib, remaining: 900 * mib }, 85, 200),
        false,
    );
    assert.equal(
        storageWarning({ usage: 850 * mib, quota: 1000 * mib, remaining: 150 * mib }, 85, 50),
        true,
    );
});

test('account connection settings have one route and the existing demo hash is retained', () => {
    const read = (file) => readFileSync(file, 'utf8');
    assert.match(
        read('src/components/settings/SettingsModal.tsx'),
        /category:\s*['"]Connectivity['"],\s*label:\s*['"]Chelys connection['"]/,
    );
    assert.ok(existsSync('src/components/settings/ChelysConnection.tsx'));
    assert.ok(!existsSync('src/components/profile/ProfileChelysSection.tsx'));
    assert.ok(read('src/components/app/AuthApp.tsx').includes('Open demo workspace'));
    assert.equal(workspaceHash(withWorkspaceLink('#local', { page: 'models' })), '#local');
    assert.equal(workspaceHash('#local'), '#local');
});

test('media quality is a validated account preference and automatic cache budgets do not change content contracts', async () => {
    const { cacheBudget, resourceScale } = await import('../../../app/src/data/resource-budget.js');
    const { presentationQuality, presentationEncoding } = await import(
        '../../../app/src/media/presentation-quality.js'
    );
    const { presentationDimensions, presentationLimits } = await import(
        '../../../app/src/media/presentation-policy.js'
    );
    const { PROJECT_FILE_LIMIT, PRIMARY_SOURCE_LIMIT } = await import(
        '../../../app/src/data/portable-limits.js'
    );
    const key = 'lyrelabs-presentation-quality';
    const storage = memory({ 'texlyre-settings': JSON.stringify({ [key]: 'high' }) });
    assert.equal(readPreference(key, storage, null), 'high');
    assert.equal(validPreference(key, 'unlimited'), false);
    assert.equal(readPreference(key, memory(), null), 'auto');
    assert.equal(resourceScale(2), 0.5);
    assert.equal(resourceScale(4), 1);
    assert.equal(resourceScale(8), 2);
    assert.deepEqual(cacheBudget(8, 16 * 1024 ** 2, 2), {
        cachePages: 4,
        cacheBytes: 8 * 1024 ** 2,
    });
    assert.equal(presentationQuality('auto', 2).width, 1280);
    assert.equal(presentationQuality('auto', 8).width, 1600);
    assert.equal(presentationQuality('high', 1).width, 1920);
    assert.deepEqual(presentationDimensions(3840, 2160, presentationQuality('high')), {
        width: 1920,
        height: 1080,
    });
    assert.equal(presentationLimits.mediaBytes, PROJECT_FILE_LIMIT);
    assert.equal(presentationLimits.sourceBytes, PRIMARY_SOURCE_LIMIT);
    const short = presentationEncoding(4_000_000, PROJECT_FILE_LIMIT, true, 1000);
    const long = presentationEncoding(4_000_000, PROJECT_FILE_LIMIT, true, 30 * 60 * 1000);
    assert.equal(short.videoBitsPerSecond, 4_000_000);
    assert.ok(long.videoBitsPerSecond < short.videoBitsPerSecond);
    assert.ok(
        ((long.videoBitsPerSecond + long.audioBitsPerSecond) * 1800) / 8 < PROJECT_FILE_LIMIT,
    );
});
