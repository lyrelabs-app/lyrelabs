// tests/contracts/recipes/recipe-independence.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    validateGeometry,
    validateObservationInput,
} from '../../../app/src/annotations/document.js';
import {
    isImageCreationTool,
    isPathGeometryId,
    isPointGeometryId,
    isSpatialGeometryId,
    registeredAnnotationTools,
} from '../../../app/src/annotations/geometry-types.js';
import { annotationShapes } from '../../../app/src/annotations/svg-shapes.js';
import {
    standaloneWorkspace,
    workspaceClassifications,
    workspaceForEntry,
} from '../../../app/src/recipes/workspace.js';
import { WorkspaceRuntimes } from '../../../app/src/workspace/runtime.js';

test('recipe point and path tools use the shared geometry validation and presentation', () => {
    const ordinary = { type: 'point', points: [[0.3, 0.4]] };
    validateGeometry(ordinary);
    for (const tool of registeredAnnotationTools) {
        if (tool.shape === 'point3d' || tool.shape === 'path3d' || tool.shape === 'points3d') {
            const geometry = {
                type: tool.id,
                vertices: Array.from(
                    { length: tool.shape === 'points3d' ? 2 : (tool.vertexCount ?? 1) },
                    (_, i) => [i + 1, (i % 2) + 2, (i % 3) + 3],
                ),
                ...(tool.shape === 'points3d' ? { members: ['first', 'second'] } : {}),
                frame: 'scene',
                units: 'm',
            };
            assert.ok(isSpatialGeometryId(tool.id));
            assert.equal(isImageCreationTool(tool.id), false);
            validateGeometry(geometry);
            assert.deepEqual(annotationShapes(geometry), []);
            assert.throws(() => validateGeometry({ ...geometry, vertices: [] }), /Invalid/);
            if (tool.shape === 'points3d') {
                assert.throws(
                    () => validateGeometry({ ...geometry, members: ['first'] }),
                    /Invalid/,
                );
                assert.throws(
                    () => validateGeometry({ ...geometry, members: ['first', 'first'] }),
                    /Invalid/,
                );
            }
            continue;
        }
        const points =
            tool.shape === 'point'
                ? ordinary.points
                : Array.from({ length: tool.vertexCount ?? tool.minVertices ?? 2 }, (_, i) => [
                      0.2 + i * 0.1,
                      0.3 + (i % 2) * 0.2,
                  ]);
        const geometry = { type: tool.id, points };
        assert.equal(isImageCreationTool(tool.id), true);
        validateGeometry(geometry);
        if (tool.shape === 'point') {
            assert.ok(isPointGeometryId(tool.id));
            if (tool.target)
                assert.deepEqual(
                    annotationShapes(geometry).map((s) => s.tag),
                    ['circle', 'line', 'line'],
                );
            else assert.deepEqual(annotationShapes(geometry), annotationShapes(ordinary));
            assert.throws(
                () =>
                    validateGeometry({
                        ...geometry,
                        points: [
                            [0.3, 0.4],
                            [0.2, 0.5],
                        ],
                    }),
                /Invalid/,
            );
        } else {
            assert.ok(isPathGeometryId(tool.id));
            const shapes = annotationShapes(geometry);
            assert(shapes.length > 0, tool.id);
            if (!tool.presentation) assert.equal(shapes[0].tag, tool.arrow ? 'line' : 'polyline');
            assert.throws(() => validateGeometry({ ...geometry, points: [[0.3, 0.4]] }), /Invalid/);
        }
    }
    assert.throws(
        () => validateGeometry({ type: 'unregistered', points: ordinary.points }),
        /Unknown/,
    );
    assert.equal(isImageCreationTool({ toString: () => 'box' }), false);
});

test('scientific observation reference validation follows the recipe declarations', () => {
    const original = { sessionId: 'session-1', index: 0, kind: 'fixation', timeMs: 8 };
    validateObservationInput(original);
    assert.throws(() => validateObservationInput({ ...original, kind: 'unregistered' }), /Invalid/);
    assert.throws(
        () => validateObservationInput({ ...original, passId: 'a', memberIndex: 0 }),
        /Invalid/,
    );
    validateObservationInput({ ...original, kind: 'reading-word', passId: 'a', memberIndex: 0 });
    assert.throws(() => validateObservationInput({ ...original, kind: 'reading-word' }), /Invalid/);
    validateObservationInput({ ...original, kind: 'text-region', regionCollection: 'regions' });
    assert.throws(
        () =>
            validateObservationInput({
                ...original,
                kind: 'text-region',
                regionCollection: 'invalid',
            }),
        /Invalid/,
    );
});

test('role selection supports multiple installed scientific presenters without choosing a domain by name', async () => {
    const calls = [];
    const runtime = (id, kinds) => ({
        id,
        version: 1,
        name: id,
        roles: ['session-presentation'],
        session: { supports: (row) => kinds.includes(row.type) },
        async initialize() {
            calls.push(id);
        },
    });
    const registry = new WorkspaceRuntimes([
        runtime('trajectory.review', ['trajectory']),
        runtime('bio.review', ['eeg']),
    ]);
    await assert.rejects(
        registry.activateRole('session-presentation'),
        /Select an installed runtime/,
    );
    const source = { type: 'eeg' };
    const supports = (runtime) => runtime.session.supports(source);
    assert.equal(registry.matchingRole('session-presentation', supports)[0].id, 'bio.review');
    await Promise.all([
        registry.activateRole('session-presentation', supports),
        registry.activateRole('session-presentation', supports),
    ]);
    assert.deepEqual(calls, ['bio.review']);
    assert.equal(registry.state('trajectory.review', 1), 'idle');
});

test('the generic workspace has no default scientific classification or implicit specialized activation', () => {
    assert.deepEqual(workspaceClassifications(standaloneWorkspace), []);
    assert.equal(workspaceForEntry(new URLSearchParams('project=test')), undefined);
    const recipe = workspaceForEntry(new URLSearchParams('snapshot=example'));
    assert.ok(recipe);
    assert.equal(recipe, standaloneWorkspace);
    assert.deepEqual(workspaceClassifications(recipe), []);
    assert.deepEqual(
        workspaceClassifications(workspaceForEntry(new URLSearchParams('live=9'))),
        [],
    );
});
