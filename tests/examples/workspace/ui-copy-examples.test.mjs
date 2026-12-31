// tests/examples/workspace/ui-copy-examples.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { projectCategoryIcon } from '../../../app/src/projects/template-catalogue.js';
import { iconGlyphs } from '../../../src/workspace/icon-glyphs.ts';

const read = (p) => readFileSync(p, 'utf8');
test('batch, inference, storage maintenance and deletion have distinct glyphs', () => {
    for (const [a, b] of [
        ['batch', 'cpu'],
        ['batch', 'training'],
        ['storage-cleanup', 'trash'],
        ['storage-cleanup', 'clear'],
        ['reset', 'stop'],
        ['disconnect', 'stop'],
        ['explore', 'play'],
    ]) {
        assert.ok(iconGlyphs[a] && iconGlyphs[b]);
        assert.notDeepEqual(iconGlyphs[a], iconGlyphs[b]);
    }
    assert.match(
        read('packages/plugins/datasets/src/components/RecordBrowser.tsx'),
        /icon="batch"[\s\S]{0,220}Process records/,
    );
    assert.match(
        read('src/components/workspace/ExploreDatasetPanel.tsx'),
        /id:\s*'flows',\s*icon:\s*'batch'/,
    );
    const { id, label, title, icon } = JSON.parse(read('packages/plugins/models/plugin.json'))
        .pages[0];
    assert.deepEqual([id, label, title, icon], ['models', 'Models', 'Models', 'cpu']);
});
test('storage cleanup labels, glyph and confirmation agree', () => {
    for (const f of ['DatasetEditor', 'LazyDatasetEditor']) {
        const s = read(`packages/plugins/datasets/src/components/${f}.tsx`);
        assert.match(
            s,
            /icon="storage-cleanup"[\s\S]*?confirmAction\(\s*uiText\(\s*'Remove unused data parts from this dataset\?',?\s*\),?\s*\)[\s\S]*?Clean up storage/,
        );
        assert.doesNotMatch(s, /Reclaim obsolete/);
    }
});
test('static definition import help belongs to its disclosure heading', () => {
    const s = read('src/components/common/StaticDefinitionImport.tsx');
    assert.match(s, /<SectionSummary>[\s\S]*?<InfoTooltip[\s\S]*?<\/SectionSummary>/);
    assert.doesNotMatch(s, /Only declarative JSON|No scripts or model weights/);
    assert.match(s, /icon="import"/);
});
test('all bundled gallery entries use the naming, copy and category glyph conventions', () => {
    const data = JSON.parse(read('examples/projects/index.json'));
    assert(data.templates.length >= 61, 'Published gallery must retain the established examples');
    assert(data.templates.some((entry) => entry.id === 'local-language-studio'));
    assert(data.templates.some((entry) => entry.id === 'moonshine-live-transcription'));
    const names = new Set();
    for (const entry of data.templates) {
        assert.ok(entry.name.startsWith(`${entry.category} · `), entry.id);
        assert.ok(!names.has(entry.name), entry.name);
        names.add(entry.name);
        assert.ok(entry.description.length >= 40 && entry.description.length <= 160, entry.id);
        assert.doesNotMatch(
            entry.description,
            /;|\b(?:not|never|without|cannot|only)\b/i,
            entry.id,
        );
        assert.ok(iconGlyphs[projectCategoryIcon(entry.category)], entry.category);
        assert.notEqual(projectCategoryIcon(entry.category), 'examples');
        assert.deepEqual(entry.tags, [...new Set(entry.tags)].sort());
    }
});
test('authored standard command templates distinguish reset, explore, training and disconnect', () => {
    const s = read('src/flows/workspace-controls.ts');
    for (const [capability, icon] of [
        ['simulation.reset', 'reset'],
        ['simulation.explore', 'explore'],
        ['simulation.train', 'training'],
        ['simulation.train-open', 'session'],
        ['capture.disconnect', 'disconnect'],
    ])
        assert.match(s, new RegExp(`'${capability}',\\s*'[^']+',\\s*'${icon}'`));
});
