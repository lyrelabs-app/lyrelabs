// tests/acceptance/plugin-absence.acceptance.mjs
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { absenceFixture } from '../helpers/absence-fixture.mjs';

const { target: root, run, compile, dispose } = absenceFixture('plugin');
try {
    const profilePath = join(root, 'app-config.json');
    const profile = JSON.parse(await readFile(profilePath, 'utf8'));
    profile.plugins = [];
    profile.enabledPlugins = [];
    profile.defaultPage = '';
    await writeFile(profilePath, JSON.stringify(profile));
    await rm(join(root, 'packages/plugins'), { recursive: true, force: true });
    compile();
    assert.doesNotMatch(
        await readFile(join(root, 'packages/plugin-host/generated.tsx'), 'utf8'),
        /import\("\.\.\/plugins\//,
    );
    run([
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
            import { registry, installedPluginIds, pluginActions } from './app/src/plugin-host/catalogue.js';
            import { contentPages } from './app/src/workspace/pages.js';
            import { standaloneWorkspace, navigationFor } from './app/src/recipes/workspace.js';
            import { initialTasks, projectResourceFilter } from './app/src/projects/tasks.js';
            import { createFlowImporterRegistry } from './app/src/flows/importer-catalogue.js';
            assert.deepEqual(registry.list(), []);
            assert.deepEqual(installedPluginIds(['datasets','environments']), []);
            assert(!contentPages.includes('datasets'));
            assert(!contentPages.includes('environments'));
            assert.deepEqual(navigationFor(standaloneWorkspace), []);
            assert.equal(standaloneWorkspace.home, '');
            assert(!contentPages.includes('flows'));
            assert.deepEqual(contentPages, []);
            const visible = projectResourceFilter(initialTasks(undefined, ['electrical-circuits']));
            assert.deepEqual(pluginActions('flow-schematic', [], undefined, visible), []);
            assert.deepEqual(pluginActions('explore.home', [], undefined, visible), []);
            assert.ok(createFlowImporterRegistry(undefined, 'circuit', visible).find('filter.cir','spice'));`,
    ]);
    run([
        '--test',
        '--test-concurrency=3',
        'tests/integration/flows/manual-source-steps.test.mjs',
        'tests/examples/workspace/composed-environment-examples.test.mjs',
        'tests/integration/authoring/environment-hierarchy.test.mjs',
        'tests/integration/authoring/environment-sensing.test.mjs',
        'tests/integration/authoring/environment-program.test.mjs',
        'tests/integration/authoring/environment-controls.test.mjs',
        'tests/integration/authoring/environment-workspace.test.mjs',
        'tests/unit/execution/task-descriptor.test.mjs',
        'tests/integration/execution/task-execution.test.mjs',
        'tests/integration/execution/task-lifecycle.test.mjs',
        'tests/examples/execution/task-compilers.test.mjs',
        'tests/integration/execution/task-development-workspace.test.mjs',
    ]);
    run(['scripts/build/bundle-ui.mjs']);
} finally {
    dispose();
}
