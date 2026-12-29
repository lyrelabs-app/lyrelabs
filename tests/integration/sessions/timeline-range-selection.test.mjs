// tests/integration/sessions/timeline-range-selection.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { editTimelineRanges, timelineRangeIds } from '../../../app/src/viewers/timeline-ranges.js';
import { activityStepExtent } from '../../../app/src/viewers/viewport-editing.js';

test('timeline range selection includes overlapping intervals and indexed points in either direction', () => {
    const items = [
        { id: 'a', start: 0, end: 4 },
        { id: 'b', start: 6, end: 6 },
        { id: 'c', start: 9, end: 12 },
    ];
    assert.deepEqual(timelineRangeIds(items, 4, 10), ['a', 'b', 'c']);
    assert.deepEqual(timelineRangeIds(items, 10, 4), ['a', 'b', 'c']);
    assert.deepEqual(timelineRangeIds(items, 5, 8), ['b']);
    assert.deepEqual(timelineRangeIds(items, 7, 8), []);
    assert.deepEqual(timelineRangeIds(items, NaN, 8), []);
    assert.equal(editTimelineRanges([items[1]], 2, 'move', 10, true)[0].start, 8);
});

test('simulation activity uses shared step coordinates rather than cumulative episode offsets', () => {
    const activity = { position: 8, extent: 10, segments: [{ extent: 15 }, { extent: 8 }] };
    assert.equal(activityStepExtent(activity), 15);
    assert.equal(activityStepExtent({ ...activity, extent: 20 }), 20);
    assert.equal(activityStepExtent({ position: 0, segments: [] }), 1);
});

test('numbered recorded episodes resolve to simulation rather than generic JSON', async () => {
    const { viewport } = await import(
        '../../../app/src/recipes/packages/lyrelabs.simulation/viewport.js'
    );
    for (const name of [
        'simulation.episode.json',
        'simulation-1.episode.json',
        'simulation-23.episode.json',
        'maze.simulation.json',
    ])
        assert.ok(viewport.supports({ name, mime: 'application/json' }, 'primary'));
    assert.equal(
        viewport.supports({ name: 'ordinary.json', mime: 'application/json' }, 'primary'),
        false,
    );
});

test('range editing partitions partial, disjoint and point annotations without deleting unaffected pieces', async () => {
    const { partitionAnnotationRange } = await import(
        '../../../app/src/viewers/timeline-ranges.js'
    );
    assert.deepEqual(
        partitionAnnotationRange(
            { start: 0, end: 1000 },
            [
                { start: 100, end: 300 },
                { start: 200, end: 400 },
                { start: 700, end: 800 },
            ],
            false,
        ),
        {
            selected: [
                { start: 100, end: 400 },
                { start: 700, end: 800 },
            ],
            retained: [
                { start: 0, end: 100 },
                { start: 400, end: 700 },
                { start: 800, end: 1000 },
            ],
        },
    );
    assert.deepEqual(partitionAnnotationRange({ start: 1, end: 9 }, [{ start: 3, end: 5 }], true), {
        selected: [{ start: 3, end: 5 }],
        retained: [
            { start: 1, end: 2 },
            { start: 6, end: 9 },
        ],
    });
    assert.deepEqual(partitionAnnotationRange({ start: 5, end: 5 }, [{ start: 1, end: 5 }], true), {
        selected: [{ start: 5, end: 5 }],
        retained: [],
    });
    assert.deepEqual(
        partitionAnnotationRange({ start: 500, end: 500 }, [{ start: 100, end: 500 }], false),
        { selected: [], retained: [{ start: 500, end: 500 }] },
    );
});

test('timeline docking retains its explicit position and existing sticky preference', async () => {
    const { parseExplorerPreferences } = await import('../../../app/src/viewers/preferences.js');
    assert.equal(
        parseExplorerPreferences({ timelinePosition: 'top', timelineMode: 'sticky' })
            .timelinePosition,
        'top',
    );
    assert.equal(
        parseExplorerPreferences({ timelinePosition: 'top', timelineMode: 'sticky' }).timelineMode,
        'sticky',
    );
    assert.equal(parseExplorerPreferences({ timelinePosition: 'left' }).timelinePosition, 'bottom');
});

test('shared timeline opens in direct clip editing mode and clears stale range selection', async () => {
    const { readFile } = await import('node:fs/promises');
    const surface = await readFile('src/components/review/TrackSurface.tsx', 'utf8');
    const css = await readFile('src/styles/components/review.css', 'utf8');
    assert.match(surface, /const \[rangeMode, setRangeMode\] = useState\(false\)/);
    assert.match(
        surface,
        /if \(rangeMode\) setRangeSelection\(\[\]\);\s*setRangeMode\(!rangeMode\)/,
    );
    assert.match(
        surface,
        /!rangeMode\s*&&\s*\(event\.target as HTMLElement\)\s*\.closest\(\s*'\.annotation-marker\.editable'\s*,?\s*\)/,
    );
    assert.match(
        css,
        /\.shared-track-surface\.range-mode \.track-range \.annotation-marker\s*\{\s*pointer-events:\s*none/,
    );
});

test('changing an independent timeline axis opens its source and resets the shared timeline selection', async () => {
    const { readFile } = await import('node:fs/promises');
    const [surface, timeline, explore, annotations] = await Promise.all(
        [
            'src/components/review/TrackSurface.tsx',
            'src/components/review/Timeline.tsx',
            'src/components/workspace/ExplorePage.tsx',
            'src/components/viewer/ViewerAnnotations.tsx',
        ].map((path) => readFile(path, 'utf8')),
    );
    assert.match(timeline, /<SharedTracks\s+key=\{coordinateOwner\}\s+windowSeconds=\{seconds\}/);
    assert.match(explore, /coordinateOwner=\{[\s\S]*?sourceInstanceKey\(sample\)/);
    assert.match(surface, /if\s*\(chosen\?\.activate\)\s*\{\s*chosen\.activate\(\);\s*return;/);
    assert.match(annotations, /activateSource=\{\s*mapped\s*\?\s*undefined\s*:\s*\(\)\s*=>/);
    assert.match(explore, /clock\.reset\(\);\s*initialSourcePosition\.current\s*=/);
});
