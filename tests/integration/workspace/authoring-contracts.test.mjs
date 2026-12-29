// tests/integration/workspace/authoring-contracts.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { planarVertexBounds } from '../../../app/src/annotations/constraints.js';
import { geometryTypes } from '../../../app/src/annotations/geometry-types.js';
import { describeAuthoringContract } from '../../../app/src/capabilities/authoring-contracts.js';
import { authoringContracts } from '../../../app/src/catalogue/generated/authoring-contracts.js';
import {
    annotationAuthoringContract,
    describeAnnotationGeometry,
} from '../../../app/src/datasets/annotation-contract.js';
import { editRecordAnnotations } from '../../../app/src/datasets/annotation-edits.js';
import { recordAuthoringContract } from '../../../app/src/datasets/authoring-contract.js';
import {
    applyReviewFields,
    evaluateCompletion,
    parseCompletionPolicy,
} from '../../../app/src/datasets/completion-policy.js';
import { parseConfig } from '../../../app/src/datasets/manifest.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import {
    describeNodeDefinition,
    nodeSettingControls,
} from '../../../app/src/flows/node-contract.js';
import {
    entityComponentContracts,
    optionalComponents,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/components.js';
import {
    environmentDraftDefaults,
    makeScenario,
    newEnvironmentDesign,
} from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';

const config = {
    version: 1,
    id: 'microscopy',
    name: 'Microscopy',
    targetCount: 2,
    quotas: [{ modality: 'image', source: 'lab', count: 2 }],
    settings: {
        fields: [
            {
                key: 'exposure',
                label: 'Exposure',
                type: 'number',
                min: 1,
                max: 20,
                default: 5,
                unit: 'ms',
            },
        ],
        annotationField: { key: 'regions', format: 'items' },
        completionPolicy: {
            version: 1,
            profiles: [
                {
                    id: 'review',
                    criteria: [
                        {
                            id: 'quality',
                            kind: 'field',
                            label: 'Image focus',
                            field: 'focus',
                            valueType: 'enum',
                            allowed: ['sharp', 'blurred'],
                            choiceDescriptions: {
                                sharp: 'Cell boundaries are distinguishable.',
                                blurred: 'Cell boundaries cannot be reliably distinguished.',
                            },
                        },
                        {
                            id: 'region',
                            kind: 'annotation',
                            label: 'Region',
                            type: 'box',
                            assetIndex: 0,
                            minCount: 1,
                        },
                    ],
                },
            ],
        },
    },
};
const asset = { hash: 'a'.repeat(64), name: 'micrograph.png', mime: 'image/png', size: 10 };
const record = { id: 'r1', modality: 'image', source: 'lab', assets: [asset], fields: {} };
test('discover current type declarations with bounded pagination and owner scope', () => {
    const pages = [
        'explore',
        'datasets',
        'flows',
        'environments',
        'experiments',
        'models',
        'walkthroughs',
    ];
    const domains = JSON.parse(describeAuthoringContract({}, () => {}, pages)).items.map(
        (item) => item.domain,
    );
    const standalone = JSON.parse(describeAuthoringContract({}, () => {}, ['experiments']));
    assert.deepEqual(
        standalone.items.map((item) => item.domain),
        ['experiments'],
    );
    assert.deepEqual(new Set(domains), new Set(Object.keys(authoringContracts)));
    for (const domain of domains) {
        const items = [];
        let offset = 0;
        do {
            const page = JSON.parse(describeAuthoringContract({ domain, offset }, () => {}, pages));
            items.push(...page.items);
            offset = page.nextOffset;
        } while (offset !== null);
        assert.equal(items.length, authoringContracts[domain].entries.length);
        assert.ok(items.every((entry) => entry.declaration && entry.id));
    }
    assert.throws(
        () => describeAuthoringContract({ domain: 'environments' }, () => {}, ['datasets']),
        /unavailable/,
    );
});
test('record discovery includes author-defined semantics and actual annotation storage', () => {
    const checked = parseConfig(config);
    const result = recordAuthoringContract(checked, record);
    assert.equal(result.fieldDefinitions[0].default, 5);
    assert.equal(result.fieldDefinitions[0].unit, 'ms');
    assert.equal(
        result.completion.results[0].criterion.choiceDescriptions.sharp,
        'Cell boundaries are distinguishable.',
    );
    assert.equal(result.annotationContract.storage.key, 'regions');
    assert.equal(result.assets[0].assetIndex, 0);
    assert.deepEqual(
        result.annotationContract.geometryTypes,
        annotationAuthoringContract().geometryTypes,
    );
    assert.equal(result.annotationContract.requiredTypes[0].type, 'box');
    assert.deepEqual(result.annotationContract.requiredTypes[0].properties.points.minItems, 2);
    assert.equal(result.completion.status, 'pending');
    const edited = applyReviewFields(checked, record, { focus: 'sharp', exposure: 8 });
    assert.equal(edited.fields.focus, 'sharp');
    assert.equal(
        evaluateCompletion(edited, parseCompletionPolicy(config.settings.completionPolicy), checked)
            .status,
        'partial',
    );
    assert.deepEqual(record.fields, {});
    assert.throws(
        () => applyReviewFields(checked, record, { focus: 'unknown' }),
        /Invalid review value/,
    );
    assert.throws(() => applyReviewFields(checked, record, { exposure: 22 }), /invalid number/);
    assert.throws(
        () => applyReviewFields(checked, record, { recipeHash: 'invented' }),
        /Invalid review field/,
    );
});
test('annotation discovery and record editing use identical registered geometry limits', () => {
    for (const type of geometryTypes) {
        const contract = describeAnnotationGeometry(type);
        const bounds = planarVertexBounds(type);
        if (bounds) {
            assert.equal(contract.properties.points.minItems, bounds.minItems);
            assert.equal(contract.properties.points.maxItems, bounds.maxItems);
        }
    }
    const box = {
        id: 'region',
        label: 'Cell',
        assetHash: asset.hash,
        geometry: {
            type: 'box',
            points: [
                [0.1, 0.2],
                [0.7, 0.8],
            ],
        },
    };
    assert.equal(
        editRecordAnnotations(config, record, [{ type: 'add', item: box }]).items.length,
        1,
    );
    assert.throws(
        () =>
            editRecordAnnotations(config, record, [
                {
                    type: 'add',
                    item: {
                        ...box,
                        geometry: { type: 'box', x: 14, y: 0, width: 84, height: 112 },
                    },
                },
            ]),
        /box geometry/,
    );
});
test('installed recipe node discovery uses inspector controls and resolved ports', () => {
    const registry = createNodeRegistry();
    let checked = 0;
    for (const node of registry.list()) {
        if (!node.validateSettings(node.defaults)) continue;
        const instance = {
            id: 'node',
            type: node.id,
            version: node.version,
            x: 0,
            y: 0,
            settings: { ...node.defaults },
        };
        const resolved = registry.resolve(instance);
        if (!resolved || !resolved.validateSettings(instance.settings)) continue;
        const result = describeNodeDefinition(registry, node.id, node.version, instance);
        assert.deepEqual(result.settingControls, nodeSettingControls(resolved, instance.settings));
        assert.deepEqual(result.inputs, resolved.inputs);
        assert.deepEqual(result.outputs, resolved.outputs);
        checked++;
    }
    assert.ok(checked > 10);
});
test('environment component discovery uses registered definitions and defaults', () => {
    const contracts = entityComponentContracts();
    for (const definition of optionalComponents) {
        const contract = contracts.find((c) => c.id === definition.id);
        assert.deepEqual(contract.fields, definition.fields);
        assert.ok(contract.defaults);
    }
    const design = newEnvironmentDesign();
    assert.doesNotThrow(() =>
        makeScenario(design, environmentDraftDefaults.seed, environmentDraftDefaults.maxSteps),
    );
});

test('large contract values are inspectable without truncating nested fields', async () => {
    const { inspectResult } = await import('../../../app/src/capabilities/results.js');
    const data = {
        settings: {
            options: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'a'.repeat(200) })),
        },
    };
    const root = JSON.parse(inspectResult(data, {}));
    assert.equal(root.items[0].key, 'settings');
    assert.deepEqual(root.items[0].path, ['settings']);
    const options = JSON.parse(inspectResult(data, { path: ['settings', 'options'] }));
    assert.equal(options.total, 200);
    assert.ok(options.nextOffset > 0);
    assert.deepEqual(
        JSON.parse(inspectResult(data, { path: ['settings', 'options', '199'] })).value,
        data.settings.options[199],
    );
    assert.throws(() => inspectResult(data, { path: ['constructor'] }), /Invalid resource path/);
});

test('model definitions resolve the same registered settings and validation as their Flows', async () => {
    const { modelStarters } = await import('../../../app/src/models/starters.js');
    const { parseModel, modelNode } = await import('../../../app/src/models/definition.js');
    const registry = createNodeRegistry();
    let checked = 0;
    for (const starter of modelStarters.filter((item) => item.download)) {
        const model = parseModel(JSON.stringify(starter.create()), registry);
        const node = modelNode(model),
            result = describeNodeDefinition(registry, node.type, node.version, node);
        assert.deepEqual(result.settings, node.settings);
        assert.deepEqual(
            result.settingControls,
            nodeSettingControls(registry.resolve(node), node.settings),
        );
        checked++;
    }
    assert.ok(checked > 0);
});

test('owner edit DTOs are extracted for both validation and execution', async () => {
    const { capabilityArgumentSchemas } = await import(
        '../../../app/src/catalogue/generated/capability-argument-schemas.js'
    );
    const validate = capabilityArgumentSchemas['datasets.validate_annotations'].edits;
    const edit = capabilityArgumentSchemas['datasets.edit_annotations'].edits;
    assert.deepEqual(validate, edit);
    assert.equal(validate.type, 'array');
    assert.deepEqual(
        validate.items.anyOf.map((item) => item.properties.type.const),
        ['add', 'update', 'remove'],
    );
    assert.deepEqual(validate.items.anyOf[0].required, ['type', 'item']);
    assert.throws(
        () => editRecordAnnotations(config, record, [{ type: 'add' }]),
        /edits\[0\].*missing item/,
    );
});

test('mapped handler arguments inherit the delegated owner validators', async () => {
    const { capabilityArgumentSchemas } = await import(
        '../../../app/src/catalogue/generated/capability-argument-schemas.js'
    );
    const { capabilityArgumentIssues } = await import('../../../app/src/capabilities/schema.js');
    const add = capabilityArgumentSchemas['datasets.annotate_record'];
    const edit = capabilityArgumentSchemas['datasets.edit_annotations'];
    for (const key of ['dataset', 'record', 'revision']) {
        assert.equal(add[key].type, 'string');
        assert.deepEqual(add[key], edit[key]);
    }
    const definition = {
        id: 'datasets.annotate_record',
        required: ['dataset', 'record', 'revision', 'items'],
    };
    assert.deepEqual(
        capabilityArgumentIssues(definition, {
            dataset: 'digits',
            record: 0,
            revision: 'a'.repeat(64),
            items: [],
        }).map((issue) => issue.path),
        ['record'],
    );
});
