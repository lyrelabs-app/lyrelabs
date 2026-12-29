// tests/contracts/ui/icon-semantics.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { bundledPlugins } from '../../../app/src/catalogue/generated/bundled-plugins.js';
import { projectProfiles } from '../../../app/src/projects/profiles.js';
import { iconGlyphs, projectScopeIcon } from '../../../app/src/workspace/icon-glyphs.js';

const pairs = [
    ['environment', 'scene3d'],
    ['circuit', 'cpu'],
    ['environment', 'camera-view'],
    ['environment', 'slice-plane'],
    ['camera-view', 'camera-projection'],
    ['range-navigation', 'range-select'],
    ['layers', 'spectrum'],
    ['spectrum', 'spectral-analysis'],
    ['palette', 'intensity-stretch'],
    ['actuators', 'joint-controls'],
    ['link', 'connect'],
    ['unlink', 'disconnect'],
    ['file', 'open-file'],
    ['folder', 'open-folder'],
    ['import', 'upload'],
    ['export', 'download'],
    ['copy', 'duplicate'],
    ['refresh', 'reset'],
    ['reset', 'undo'],
    ['reset', 'redo'],
    ['reset', 'sync'],
    ['reset', 'step'],
    ['refresh', 'sync'],
    ['cloud-storage', 'database'],
    ['explore', 'eye'],
    ['plugin', 'open-with'],
    ['layout-split', 'layout-vertical'],
];
test('unrelated action roles have distinct glyphs', () => {
    for (const [a, b] of pairs) {
        assert.ok(iconGlyphs[a] && iconGlyphs[b]);
        assert.notDeepEqual(iconGlyphs[a], iconGlyphs[b], `${a} and ${b}`);
    }
});
test('same purpose aliases use one shared definition', () => {
    for (const [a, b] of [
        ['info', 'timeline-info'],
        ['move', 'transform-move'],
        ['sliders', 'sliders-vertical'],
    ])
        assert.equal(iconGlyphs[a], iconGlyphs[b]);
});
test('both presentation adapters share the same glyph registry', () => {
    assert.match(readFileSync('src/components/common/Icons.tsx', 'utf8'), /workspace\/icon-glyphs/);
    assert.match(
        readFileSync('src/viewers/renderers/spatial-camera-controls.ts', 'utf8'),
        /createDomIcon/,
    );
});
test('all public glyphs are populated and use recognized SVG primitives', () => {
    for (const [key, g] of Object.entries(iconGlyphs)) {
        assert.ok(g.shapes.length, key);
        for (const s of g.shapes)
            assert.match(s.tag, /^(path|rect|circle|ellipse|line|polyline|polygon)$/);
    }
});

test('Plugin cards and navigation pages use distinct glyphs within each group', () => {
    const pages = bundledPlugins.flatMap((plugin) => plugin.pages ?? []);
    for (const items of [bundledPlugins, pages]) {
        const owners = new Map();
        for (const { id, icon } of items) {
            const glyph = iconGlyphs[icon];
            assert.ok(glyph, `Missing icon for ${id}`);
            assert.ok(!owners.has(glyph), `${id} shares an icon with ${owners.get(glyph)}`);
            owners.set(glyph, id);
        }
    }
});

test('project scopes have dedicated symbols apart from workspace actions', () => {
    const paths = new Map();
    for (const [id, glyph] of Object.entries(iconGlyphs)) {
        if (!id.startsWith('scope-') && glyph.shapes.length === 1)
            paths.set(glyph.shapes[0].attributes.d, id);
    }
    for (const { id } of projectProfiles()) {
        const key = projectScopeIcon(id);
        assert.equal(key, `scope-${id}`);
        const path = iconGlyphs[key].shapes[0].attributes.d;
        assert.match(path, /^M/);
        assert.ok(!paths.has(path), `${id} repeats ${paths.get(path)}`);
        paths.set(path, id);
    }
    assert.equal(projectScopeIcon('unregistered'), projectScopeIcon('standalone'));
});
