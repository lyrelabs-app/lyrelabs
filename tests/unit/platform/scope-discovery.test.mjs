// tests/unit/platform/scope-discovery.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtinCatalogue } from '../../../app/src/catalogue/builtins.js';
import { createFlowImporterRegistry } from '../../../app/src/flows/importer-catalogue.js';
import { pluginActions } from '../../../app/src/plugin-host/catalogue.js';
import {
    createScopeClassification,
    initialTasks,
    projectResourceFilter,
    selectScope,
    setResourceOverride,
    validateTasks,
} from '../../../app/src/projects/tasks.js';

const scope = (...ids) => initialTasks(undefined, ids, ['common']);
const discover = (...ids) => projectResourceFilter(scope(...ids));
const importers = (visible, editor) =>
    createFlowImporterRegistry(undefined, editor, visible)
        .list()
        .map((item) => item.id);
const physical = 'numerical.physical@1';

test('field, task and research selections discover the same study contributions without engineering siblings', () => {
    const studies = builtinCatalogue.resources.filter(
        (r) => r.kind === 'node' && /^(environment\.study-|experiment\.)/.test(r.id),
    );
    assert.ok(studies.length >= 5);
    for (const id of [
        'psychology',
        'medicine',
        'neuroscience',
        'human-robot-interaction',
        'humanities',
        'market-research',
        'protocols',
        'questionnaires',
        'eeg-studies',
        'gaze-studies',
        'psychophysics',
    ]) {
        const visible = discover(id);
        assert.equal(visible('environment-importer', 'psychopy', false), true, id);
        assert.equal(visible('flow-feature', 'adaptive-staircases', false), true, id);
        for (const node of studies) assert.ok(visible(node.kind, node.id), node.id);
        assert.equal(visible('node', 'physical.gas-pipe'), false, id);
        assert.equal(visible('node', 'physical.resistor'), false, id);
        assert.equal(visible('flow-execution-profile', physical), false, id);
        assert.deepEqual(importers(visible), [], id);
    }
});

test('a single fluid collection includes parent resources without adjacent collections or study tools', () => {
    const steam = discover('two-phase-flow');
    assert.ok(steam('node', 'physical.steam-nozzle'));
    assert.ok(steam('flow-execution-profile', physical));
    assert.ok(steam('flow-importer', 'modelica'));
    for (const other of [
        'physical.gas-pipe',
        'physical.resistor',
        'environment.study-response',
        'experiment.timeline',
    ])
        assert.equal(steam('node', other), false, other);
    assert.deepEqual(importers(steam, 'circuit'), []);
    assert.equal(steam('environment-importer', 'psychopy'), false);
    const fluid = discover('fluid-systems');
    assert.ok(fluid('node', 'physical.steam-nozzle'));
    assert.ok(fluid('node', 'physical.gas-pipe'));
    assert.equal(fluid('flow-feature', 'electrical-circuits'), false);
    assert.equal(discover('numeric')('flow-execution-profile', physical), false);
});

test('a multidisciplinary project can override an individual resource without enabling its siblings', () => {
    let config = selectScope(scope('questionnaires'), 'gas-dynamics', true);
    config = createScopeClassification(config, 'research-project', 'instrument', 'Instrument', [
        'protocols',
    ]);
    config = selectScope(config, 'instrument', true);
    const ref = { kind: 'flow-importer', id: 'spice' };
    config = validateTasks({ ...config, additions: { instrument: [ref] } });
    assert.ok(projectResourceFilter(config)('node', 'physical.gas-pipe'));
    assert.ok(projectResourceFilter(config)('environment-importer', 'psychopy'));
    assert.deepEqual(importers(projectResourceFilter(config), 'circuit'), ['spice']);
    config = setResourceOverride(config, ref, 'exclude');
    assert.deepEqual(importers(projectResourceFilter(config), 'circuit'), []);
    config = setResourceOverride(config, { kind: 'node', id: 'physical.resistor' }, 'include');
    const visible = projectResourceFilter(config);
    assert.ok(visible('node', 'physical.resistor'));
    assert.equal(visible('node', 'physical.diode'), false);
    assert.equal(visible('flow-feature', 'electrical-circuits'), false);
});

test('both circuit entry points require the plugin and the matching feature, while Flows retain standalone adapters', () => {
    const electrical = discover('electrical-circuits');
    const study = discover('psychophysics');
    for (const slot of ['explore.home', 'flow-schematic']) {
        const edit = (enabled, visible) =>
            pluginActions(slot, enabled, undefined, visible).filter(
                ({ action }) => action.command === 'edit-circuit',
            );
        assert.equal(edit(['circuits'], electrical).length, 1);
        assert.deepEqual(edit(['circuits'], study), []);
        assert.deepEqual(edit([], electrical), []);
        assert.deepEqual(edit(['circuits'], undefined), []);
    }
    assert.deepEqual(importers(electrical, 'circuit').sort(), [
        'circuit-archive',
        'circuitjs',
        'kicad',
        'ltspice',
        'spice',
    ]);
    assert.ok(
        createFlowImporterRegistry()
            .list()
            .some((r) => r.id === 'spice'),
    );
});
