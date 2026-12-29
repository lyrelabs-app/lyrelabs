// tests/unit/models/browser-analysis-contracts.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { decodeMask } from '../../../app/src/annotations/mask.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { monoPCM } from '../../../app/src/media/transforms.js';
import { isBrowserPackageModel, isModelNode } from '../../../app/src/models/browser-model-types.js';
import { parseBrowserModelPackage } from '../../../app/src/models/browser-package.js';
import { modelKey, modelNode } from '../../../app/src/models/definition.js';
import { modelStarter, modelStarters } from '../../../app/src/models/starters.js';
import { resourceEnabled } from '../../../app/src/projects/tasks.js';
import { isDesign } from '../../../app/src/recipes/packages/lyrelabs.environment-composition/definition.js';
import {
    analysisModels,
    analysisProfiles,
} from '../../../app/src/recipes/packages/lyrelabs.transformers-analysis/defaults.js';
import {
    analysisOutput,
    classificationScores,
    detectionBoxes,
    embeddingValues,
    segmentationAnnotations,
} from '../../../app/src/recipes/packages/lyrelabs.transformers-analysis/results.js';
import {
    fitPremise,
    hypothesisTemplate,
    limitEncoderInput,
} from '../../../app/src/recipes/packages/lyrelabs.transformers-analysis/text-input.js';

test('segmentation uses native mask geometry and rejects malformed arrays', () => {
    const a = segmentationAnnotations(
        [{ label: 'face', width: 2, height: 2, pixels: Uint8Array.of(1, 0, 1, 1) }],
        'a'.repeat(64),
    );
    assert.deepEqual([...decodeMask(a.annotations[0].geometry)], [1, 0, 1, 1]);
    assert.throws(() =>
        segmentationAnnotations(
            [{ label: 'face', width: 2, height: 2, pixels: Uint8Array.of(1) }],
            'a'.repeat(64),
        ),
    );
});
test('classification and embedding contracts reject invalid inference results', () => {
    assert.equal(
        classificationScores([
            { label: 'negative', score: 0.1 },
            { label: 'positive', score: 0.9 },
        ])[0].label,
        'positive',
    );
    assert.throws(() => classificationScores([{ label: 'x', score: NaN }]));
    assert.equal(embeddingValues(Array(384).fill(0.1)).length, 384);
    assert.throws(() => embeddingValues([1]));
});
test('browser package models share the same model-type predicate', () => {
    assert.ok(isBrowserPackageModel('model.transformers-segmentation'));
    assert.ok(isModelNode('model.onnx'));
    assert.ok(!isModelNode('image.transform'));
});
test('one conversation panel may be authored per rectangular scene', () => {
    const panel = {
        id: 'conversation',
        name: 'Conversation',
        components: {
            transform: { x: 1, y: 1 },
            geometry: { shape: 'rect', width: 6, height: 6, color: '#ffffff' },
            'conversation-panel': { title: 'Chat', placeholder: 'Message', accent: '#0f766e' },
        },
    };
    const design = {
        version: 1,
        name: 'Chat',
        width: 10,
        height: 10,
        spatialMode: 'freeform',
        entities: [panel],
        variables: [],
        actions: [{ id: 'wait', name: 'Wait' }],
        rules: [],
    };
    assert.ok(isDesign(design));
    assert.ok(!isDesign({ ...design, entities: [panel, { ...panel, id: 'duplicate' }] }));
    assert.ok(
        !isDesign({
            ...design,
            entities: [
                {
                    ...panel,
                    components: {
                        ...panel.components,
                        geometry: { ...panel.components.geometry, shape: 'circle' },
                    },
                },
            ],
        }),
    );
});

test('every browser package binds one compatible node and its exact published inventory', async () => {
    const registry = createNodeRegistry();
    const profiles = new Set(analysisProfiles.map((profile) => profile.id));
    assert.equal(profiles.size, analysisProfiles.length);
    const checked = new Set();
    const seen = new Set();
    for (const starter of modelStarters) {
        const node = modelNode(starter.create());
        if (!profiles.has(node.type)) continue;
        const definition = registry.resolve(node);
        assert(definition.validateSettings(node.settings));
        const manifest = node.settings.package;
        assert.equal(createHash('sha256').update(manifest).digest('hex'), starter.download.sha256);
        const parsed = parseBrowserModelPackage(manifest);
        assert(starter.download.url.endsWith(`/${parsed.repository}/tree/${parsed.revision}`));
        assert(parsed.files.some((f) => f.path.endsWith('.onnx') && f.sha256));
        assert(definition.settingControls.package.choices.some((c) => c.value === manifest));
        assert(!seen.has(manifest));
        seen.add(manifest);
        checked.add(node.type);
    }
    assert.deepEqual(checked, profiles);
    assert.equal(seen.size, analysisModels.length);
    const layout = modelNode(modelStarter('table-transformer-detection'));
    assert.equal(
        registry.resolve(layout).validateSettings({ ...layout.settings, threshold: 1.2 }),
        false,
    );
    assert.equal(
        registry.resolve(layout).validateSettings({
            ...layout.settings,
            package: modelNode(modelStarter('yolos-tiny')).settings.package,
        }),
        false,
    );
    const topics = modelNode(modelStarter('mobilebert-topic'));
    const definition = registry.resolve(topics);
    assert(definition.validateSettings({ ...topics.settings, labels: 'sports, health' }));
    for (const labels of [
        'sports',
        'one,,three',
        ' One, one ',
        Array.from({ length: 17 }, (_, i) => String(i)).join(','),
    ]) {
        assert(!definition.validateSettings({ ...topics.settings, labels }));
    }
});

test('model cards, installed models and Flow nodes share the selected tasks', () => {
    const matches = (selected, starter) => {
        const scope = { enabled: selected, custom: [], additions: {} };
        const item = modelStarter(starter);
        return [
            resourceEnabled(scope, 'starter', starter),
            resourceEnabled(scope, 'model', modelKey(item)),
            resourceEnabled(scope, 'node', modelNode(item).type),
        ];
    };
    const yes = [true, true, true],
        no = [false, false, false];
    for (const id of ['trocr-small-handwritten', 'table-transformer-structure', 'dit-documents']) {
        assert.deepEqual(matches(['document-analysis'], id), yes);
        assert.deepEqual(matches(['language'], id), yes);
        assert.deepEqual(matches(['computer-vision'], id), yes);
        assert.deepEqual(matches(['plant-vision'], id), no);
        assert.deepEqual(matches(['protocols'], id), no);
    }
    assert.deepEqual(matches(['plant-vision'], 'vit-bean-leaves'), yes);
    assert.deepEqual(matches(['speech'], 'opus-en-de'), no);
    assert.deepEqual(matches(['text-translation'], 'opus-en-de'), yes);
    assert.deepEqual(matches(['token-analysis'], 'distilbert-topic'), no);
    assert.deepEqual(matches(['token-analysis'], 'bert-base-ner'), yes);
    assert.deepEqual(matches(['scene-depth', 'token-analysis'], 'depth-anything-small'), yes);
    assert.deepEqual(matches(['scene-depth', 'token-analysis'], 'bert-base-ner'), yes);
    assert.deepEqual(matches(['audio-classification'], 'wav2vec2-keywords'), yes);
    assert.deepEqual(matches(['speech'], 'smollm2-135m-wasm'), no);
});

test('table and object detections retain stable class IDs and normalized source boxes', () => {
    const labels = new Map([
        ['column', 3],
        ['table', 0],
    ]);
    const item = {
        label: 'column',
        score: 0.78,
        box: { xmin: -0.2, ymin: 0.1, xmax: 0.7, ymax: 1.1 },
    };
    const hits = detectionBoxes(
        [item, { ...item, box: { xmin: 1, ymin: 0, xmax: 1.2, ymax: 0.5 } }],
        labels,
    );
    assert.deepEqual(hits, [{ classId: 3, box: [0, 0.1, 0.7, 1], score: 0.78, label: 'column' }]);
    const hash = 'a'.repeat(64);
    assert.deepEqual(analysisOutput('object-detection', hits, hash).detections, {
        type: 'vision.detections',
        value: { sourceHash: hash, detections: hits },
    });
    assert.throws(() => detectionBoxes([{ ...item, label: 'row' }], labels));
    assert.throws(() => detectionBoxes([{ ...item, box: { ...item.box, xmax: NaN } }], labels));
    assert.throws(() => analysisOutput('object-detection', hits, ''));
});

test('browser language outputs preserve recognized text, token indices, scores and alternatives', () => {
    const text = (task, rows) => analysisOutput(task, rows, '').text.value;
    assert.equal(text('image-to-text', [{ generated_text: 'Café' }]), 'Café');
    assert.equal(text('translation', [{ translation_text: 'Merci' }]), 'Merci');
    assert.equal(text('text2text-generation', [{ generated_text: 'hello' }]), 'hello');
    assert.equal(text('question-answering', { answer: 'Surrey', score: 0.7 }), 'Surrey');
    const token = { index: 3, entity: 'B-LOC', word: 'London', score: 0.9 };
    assert.deepEqual(analysisOutput('token-classification', [token], '').entities.value, {
        tokens: [token],
    });
    assert.deepEqual(analysisOutput('token-classification', [], '').entities.value, { tokens: [] });
    assert.equal(
        text('fill-mask', [{ token_str: 'rain', score: 0.3, sequence: 'Heavy rain' }]),
        'Heavy rain',
    );
    assert.equal(
        analysisOutput(
            'zero-shot-classification',
            { labels: ['red', 'blue'], scores: [0.1, 0.9] },
            '',
        ).label.value,
        'blue',
    );
    assert.throws(() =>
        analysisOutput('zero-shot-classification', { labels: ['red'], scores: [0.1, 0.9] }, ''),
    );
    assert.throws(() => analysisOutput('token-classification', [{ ...token, index: -1 }], ''));
    assert.throws(() => text('translation', [{ generated_text: 'Merci' }]));
    assert.throws(() => text('question-answering', { answer: 'London', score: Infinity }));
    assert.throws(() => text('fill-mask', []));
});

test('audio preparation averages channels without moving the source samples', () => {
    const channels = [Float32Array.of(0.4, 1, 0), Float32Array.of(-0.4, 0, 1)];
    const mixed = monoPCM({ length: 3, numberOfChannels: 2, getChannelData: (i) => channels[i] });
    assert.deepEqual([...mixed], [0, 0.5, 0.5]);
    assert.equal(channels[0][1], 1);
});

test('browser text encoders respect finite position tables and tighter tokenizer limits', () => {
    const model = { model_type: 'roberta', pad_token_id: 1, max_position_embeddings: 514 };
    for (const [config, original, expected] of [
        [model, 1e30, 512],
        [model, 256, 256],
        [{ model_type: 'mobilebert', max_position_embeddings: 512 }, 1e30, 512],
        [{ max_position_embeddings: 128 }, undefined, 128],
        [{}, 1024, 1024],
    ]) {
        const tokenizer = { model_max_length: original };
        limitEncoderInput(tokenizer, config);
        assert.equal(tokenizer.model_max_length, expected);
    }
});

test('zero-shot inputs preserve every hypothesis within a shared token budget', () => {
    const tokenizer = {
        model_max_length: 48,
        encode(text, { add_special_tokens = true, text_pair } = {}) {
            const ids = Array.from(text);
            if (!add_special_tokens) return ids;
            return ['[CLS]', ...ids, '[SEP]', ...Array.from(text_pair), '[SEP]'];
        },
    };
    const labels = ['farming', 'art and music', 'plants'];
    const long = '🌲'.repeat(100);
    const premise = fitPremise(tokenizer, long, labels);
    assert.ok(premise.length > 0 && premise.length < long.length);
    assert.ok(/^🌲+$/u.test(premise));
    assert.equal(premise, fitPremise(tokenizer, long, labels.toReversed()));
    const sizes = labels.map(
        (label) =>
            tokenizer.encode(premise, { text_pair: hypothesisTemplate.replace('{}', label) })
                .length,
    );
    assert.equal(Math.max(...sizes), tokenizer.model_max_length);
    assert.equal(fitPremise(tokenizer, 'a short text', labels), 'a short text');
    assert.throws(() => fitPremise(tokenizer, long, ['a'.repeat(80), 'b']), /context/);
});
