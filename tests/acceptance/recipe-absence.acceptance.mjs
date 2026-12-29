// tests/acceptance/recipe-absence.acceptance.mjs
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { absenceFixture } from '../helpers/absence-fixture.mjs';

const { target, run, compile, dispose } = absenceFixture('recipe');
try {
    rmSync(join(target, 'src/recipes/packages/lyrelabs.attention-models'), { recursive: true });
    compile();
    const cases = [
        'integration/viewers/annotation-sessions.test.mjs',
        'integration/models/ocr-convergence.test.mjs',
        'integration/sessions/session-recipe-codec.test.mjs',
        'integration/evaluation/report-dataset.test.mjs',
        'unit/viewers/page-feedback.test.mjs',
        'integration/platform/extension-entry.test.mjs',
        'integration/workspace/presenter-activity.test.mjs',
        'integration/workspace/presenter-mounts.test.mjs',
        'examples/workspace/common-example-workspace.test.mjs',
        'integration/flows/manual-source-steps.test.mjs',
        'integration/models/reading-traversal.test.mjs',
    ];
    run(['--test', '--test-concurrency=4', ...cases.map((name) => `tests/${name}`)]);
    run([
        '--input-type=module',
        '-e',
        `
        import assert from 'node:assert/strict';
        import { validateGeometry } from './app/src/annotations/document.js';
        import { bundledReportDatasets } from './app/src/catalogue/generated/bundled-report-datasets.js';
        import { viewport as map } from './app/src/recipes/packages/lyrelabs.geography-map/viewport.js';
        import { viewport as scene } from './app/src/recipes/packages/lyrelabs.simulation/viewport.js';
        import { standaloneWorkspace, workspaceForEntry } from './app/src/recipes/workspace.js';
        import { workspaceRuntimes } from './app/src/workspace/runtime.js';

        assert.equal(workspaceForEntry(new URLSearchParams('live=7')), standaloneWorkspace);
        assert(!workspaceRuntimes.list().some(r => r.id === 'gaze.workspace'));
        assert.equal(bundledReportDatasets.length, 0);
        validateGeometry({ type: 'point', points: [[.2, .3]] });
        assert.throws(() => validateGeometry({ type: 'fixation', points: [[.2, .3]] }));
        for (const viewport of [map, scene]) {
            assert(viewport.annotationTools.includes('point'));
            assert(!viewport.annotationTools.includes('fixation'));
            assert(!viewport.annotationTools.includes('scanpath'));
        }
        `,
    ]);
} finally {
    dispose();
}
