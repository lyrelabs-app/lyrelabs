// tests/integration/platform/account-profiles.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { accountDefaults } from '../../../app/src/auth/account-defaults.js';
import { pluginDefaults, resolveUserData } from '../../../app/src/auth/overrides.js';
import { config } from '../../../app/src/config.js';
import { configuredCompiler } from '../../../app/src/publication/settings.js';

const base = config.userdata;
const font = 'plugin.ide.editor-font-size';
const math = 'plugin.ide.languages.latex.math-preview';
const layers = {
    default: {
        settings: {
            [font]: 14,
            [math]: 'cursor',
            'lyrelabs-workspace': { theme: 'light', chatVision: true },
            'lyrelabs-compilers': {
                'browser.typst': { format: 'svg', options: { pdfTags: false } },
            },
        },
        properties: { 'lyrelabs-docks:global': { navigation: { width: 211 } } },
    },
    local: {
        settings: { 'collab-signaling-servers': 'ws://localhost:4444', [font]: 16 },
        properties: { 'lyrelabs-workspace:global': { page: 'ide' } },
    },
    mobile: {
        settings: { [font]: 17, 'lyrelabs-workspace': { layout: 'lyrelabs-mobile' } },
        properties: {
            'lyrelabs-preview:global': { continuous: true },
            'lyrelabs-explore:global': { inspectorWidth: 275 },
        },
    },
    localMobile: {
        settings: { [font]: 18 },
        properties: { 'lyrelabs-docks:global': { navigation: { pinned: true } } },
    },
};

test('public preferences resolve per application and device without mutating previous layers', () => {
    const original = structuredClone(base);
    for (const [mobile, local, size] of [
        [false, false, 14],
        [false, true, 16],
        [true, false, 17],
        [true, true, 18],
    ]) {
        const profile = resolveUserData(base, layers, mobile, local);
        assert.equal(pluginDefaults(profile)[font], size);
        assert.equal(pluginDefaults(profile)[math], 'cursor');
        assert.equal(profile.default.settings.theme, 'light');
        assert.equal(profile.default.settings.layout, mobile ? 'lyrelabs-mobile' : 'auto');
        assert.equal(profile.default.settings.chatVision, true);
        assert.equal(profile.default.properties.page, local ? 'ide' : 'explore');
        assert.equal(profile.options.preview.continuous, mobile);
        assert.equal(profile.options.explorer.inspectorWidth, mobile ? 275 : 300);
        assert.equal(profile.options.dockPanels.navigation.width, 211);
        assert.equal(profile.options.dockPanels.navigation.pinned, (local && mobile) || undefined);
    }
    assert.deepEqual(base, original);
});

test('invalid public values cannot populate private stores, grant permissions or install tools', () => {
    const profile = resolveUserData(base, layers, true, true, [
        {
            secrets: [{ key: 'fake' }],
            records: { history: ['test'] },
            auth: { modes: { guest: { enabled: false } } },
            settings: {
                [font]: -1,
                [math]: 'invalid',
                'plugin.unknown.autorun': true,
                'lyrelabs-workspace': { token: 'fake', theme: 'missing' },
                'collab-signaling-servers': 'https://example.org',
            },
            properties: {
                'lyrelabs-workspace:global': { page: 'removed' },
                'lyrelabs-explore:global': { liveSession: true },
            },
        },
    ]);
    assert.equal(pluginDefaults(profile)[font], 18);
    assert.equal(pluginDefaults(profile)[math], 'cursor');
    assert.equal(profile.default.settings.theme, 'light');
    assert.equal(profile.default.settings.token, undefined);
    assert.equal(
        profile.default.accountSettings['collab-signaling-servers'],
        'ws://localhost:4444',
    );
    assert.equal(profile.default.properties.page, 'ide');
    assert.equal(profile.options.explorer.liveSession, undefined);
    assert.deepEqual(profile.default.secrets, []);
    assert.deepEqual(profile.default.records, {});
    assert.equal(profile.auth, undefined);
    assert.equal(profile.options.pluginSettings['plugin.unknown.autorun'], undefined);
});

test('version updates change named settings once and preserve account choices', () => {
    const data = resolveUserData(base, layers, true, false, [
        {
            version: 'profile-2',
            settings: { [font]: 19 },
            properties: { 'lyrelabs-sidebarExpanded:global': false },
            forceUpdate: { settings: [font], properties: ['lyrelabs-sidebarExpanded:global'] },
        },
    ]);
    const next = accountDefaults(
        data,
        { [font]: 12, [math]: 'off' },
        { 'lyrelabs-sidebarExpanded:global': true },
    );
    assert.equal(next.settings[font], 19);
    assert.equal(next.settings[math], 'off');
    assert.equal(next.properties['lyrelabs-sidebarExpanded:global'], false);
    const again = accountDefaults(data, { ...next.settings, [font]: 12 }, next.properties);
    assert.equal(again.settings[font], 12);
});

test('browser compiler profiles validate installed fields and formats', () => {
    const input = {
        id: 'browser.typst',
        kind: 'browser',
        formats: [{ id: 'pdf' }, { id: 'svg' }],
        fields: [{ type: 'boolean', key: 'pdfTags', default: true }],
    };
    const data = resolveUserData(base, layers, false, false);
    assert.deepEqual(configuredCompiler(input, data.options.compilers), {
        format: 'svg',
        options: { pdfTags: false },
    });
    const bad = { 'browser.typst': { format: 'exe', options: { pdfTags: 'off', unknown: 12 } } };
    assert.deepEqual(configuredCompiler(input, bad), { format: 'pdf', options: { pdfTags: true } });
});

test('scrolling can be overridden independently by preview format', () => {
    const preview = (continuousByMime) => ({
        properties: { 'lyrelabs-preview:global': { continuousByMime } },
    });
    const profiles = {
        default: { properties: { 'lyrelabs-preview:global': { continuous: true } } },
        local: preview({ 'application/pdf': false }),
        mobile: preview({ 'image/svg+xml': true }),
    };
    const { options } = resolveUserData(base, profiles, true, true, [
        preview({ invalid: false, 'text/html': 'yes' }),
    ]);
    assert.equal(options.preview.continuous, true);
    assert.deepEqual(options.preview.continuousByMime, {
        'application/pdf': false,
        'image/svg+xml': true,
    });
    assert.equal(base.options.preview.continuousByMime, undefined);
});
