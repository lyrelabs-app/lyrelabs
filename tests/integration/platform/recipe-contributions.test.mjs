// tests/integration/platform/recipe-contributions.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { builtinCatalogue } from '../../../app/src/catalogue/builtins.js';
import { decodeEvaluator } from '../../../app/src/evaluation/definition.js';
import { projectTemplates } from '../../../app/src/projects/templates.js';
import { selectedGazeService } from '../../../app/src/recipes/packages/lyrelabs.attention-models/service-selection.js';
import { sessionMetadata } from '../../../app/src/session/metadata.js';
import { WorkspaceRuntimes, workspaceRuntimes } from '../../../app/src/workspace/runtime.js';
import {
    bindExecutionService,
    selectedExecutionService,
} from '../../../app/src/workspace/service-binding.js';
import { sanitizeConfig } from '../../../app/src/workspace/state/properties.js';

test('service discovery uses protocol contributions and rejects competing protocol owners', async () => {
    const service = {
        protocol: 'robot.telemetry/1',
        bind() {},
        async connect() {},
        async disconnect() {},
    };
    const a = {
        id: 'robot.workspace',
        version: 1,
        name: 'Robotics',
        roles: [],
        executionService: service,
        async initialize() {},
    };
    const registry = new WorkspaceRuntimes([a]);
    assert.equal(registry.executionService(service.protocol), service);
    assert.equal(registry.executionService('unregistered'), undefined);
    assert.throws(
        () =>
            new WorkspaceRuntimes([a, { ...a, id: 'other.workspace' }]).executionService(
                service.protocol,
            ),
        /Ambiguous/,
    );
    const protocol = workspaceRuntimes.list().find((r) => r.id === 'gaze.workspace')
        .executionService.protocol;
    const open1 = async () => {
            throw Error('not connected');
        },
        open2 = async () => {
            throw Error('not connected');
        };
    const release1 = bindExecutionService('one', protocol, open1);
    const release2 = bindExecutionService('two', protocol, open2);
    release1();
    assert.equal(selectedExecutionService().id, 'two');
    assert.equal(selectedGazeService(), open2);
    release2();
    assert.equal(selectedExecutionService(), undefined);
    assert.equal(selectedGazeService(), null);
});

test('registered evaluation definitions cannot impersonate another declared resource', () => {
    const contribution = builtinCatalogue.resources.find(
        (r) => r.kind === 'evaluation' && r.definition?.engine === 'registered',
    );
    assert.ok(contribution);
    assert.equal(decodeEvaluator(contribution).engine, 'registered');
    assert.throws(
        () => decodeEvaluator({ ...contribution, id: 'unrelated-evaluator' }),
        /Unsupported/,
    );
});

test('core configuration defaults and generic session metadata do not expose attention-specific fields', () => {
    const props = sanitizeConfig('properties', {
        zoom: 5,
        recipeProperties: {
            unregistered: { anything: true },
            'lyrelabs.attention-models': { zoom: 2 },
        },
    });
    assert.equal(props.zoom, undefined);
    assert.equal(props.recipeProperties.unregistered, undefined);
    assert.equal(props.recipeProperties['lyrelabs.attention-models'].zoom, 2);
    const row = sessionMetadata({
        id: 'robot',
        name: 'Robot samples',
        kind: 'robot-telemetry',
        createdAt: '2026-01-01T00:00:00Z',
        events: [],
        regions: [],
    });
    assert.deepEqual(row.summaries, []);
    assert.equal(row.originalReview, false);
    assert.equal(row.fixations, undefined);
    assert.equal(row.resourceBytes, 0);
    assert.ok(projectTemplates().some((p) => p.id === 'gaze'));
    assert.ok(projectTemplates().some((p) => p.id === 'standalone'));
});
