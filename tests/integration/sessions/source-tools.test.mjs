// tests/integration/sessions/source-tools.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readStaticDefinition } from '../../../app/src/catalogue/static-definition.js';
import { createNodeRegistry } from '../../../app/src/flows/catalogue.js';
import { parseModel } from '../../../app/src/models/definition.js';
import { modelStarters } from '../../../app/src/models/starters.js';
import {
    parseSourceToolPreset,
    resolveSourceTools,
    sourceTools,
} from '../../../app/src/viewers/source-tools.js';
import { validateViewerProfile } from '../../../app/src/viewers/tools.js';

test('source tools route only available native commands or explicitly bound models', () => {
    const context = { format: 'image', commands: ['extract-text'], modelAvailable: true };
    assert.deepEqual(
        resolveSourceTools(undefined, context).map((t) => [t.tool.id, t.kind]),
        [['text.ocr', 'native']],
    );
    const pref = [{ id: 'text.ocr', enabled: true, modelKey: 'ocr@1', serviceId: 'service-1' }];
    assert.equal(resolveSourceTools(pref, { ...context, commands: [] })[0].kind, 'model');
    assert.equal(resolveSourceTools(pref, { ...context, modelAvailable: false }).length, 0);
    assert.equal(resolveSourceTools(pref, { ...context, format: 'audio' }).length, 0);
    assert.equal(resolveSourceTools([{ id: 'text.ocr', enabled: false }], context).length, 0);
    const custom = {
        id: 'camera.calibrate',
        command: 'calibrate',
        name: 'Calibration',
        description: 'Calibration',
        icon: 'camera',
        enabledByDefault: true,
    };
    assert.equal(
        resolveSourceTools(undefined, { commands: ['calibrate'], modelAvailable: false }, [
            custom,
        ])[0].tool,
        custom,
    );
    assert.equal(new Set(sourceTools.map((t) => t.id)).size, sourceTools.length);
});
test('source tool preferences preserve unavailable IDs; imported presets cannot choose local service authority', () => {
    const tools = [
        { id: 'custom.future-tool', enabled: true },
        { id: 'text.ocr', enabled: true, modelKey: 'ocr@2', serviceId: 'private-service' },
    ];
    const profile = { version: 1, tools: ['box'], sourceTools: tools };
    assert.deepEqual(validateViewerProfile(JSON.parse(JSON.stringify(profile))), profile);
    assert.deepEqual(
        parseSourceToolPreset(
            JSON.stringify({ type: 'lyrelabs.source-tools', schemaVersion: 1, tools }),
        ),
        [tools[0], { id: 'text.ocr', enabled: true, modelKey: 'ocr@2' }],
    );
    assert.throws(
        () => validateViewerProfile({ ...profile, sourceTools: [...tools, tools[0]] }),
        /Invalid source tool/,
    );
    assert.throws(
        () =>
            validateViewerProfile({
                ...profile,
                sourceTools: [{ id: 'a', enabled: true, serviceId: 's' }],
            }),
        /Invalid source tool/,
    );
    assert.throws(() => parseSourceToolPreset('{"schemaVersion":2}'), /Invalid tool preset/);
});
test('static definitions are explicit bounded credential-free fetches', async () => {
    const signal = new AbortController().signal;
    const body = await readStaticDefinition(
        'https://example.org/tool.json',
        signal,
        async (url, options) => {
            assert.equal(url, 'https://example.org/tool.json');
            assert.equal(options.credentials, 'omit');
            assert.equal(options.redirect, 'error');
            assert.equal(options.referrerPolicy, 'no-referrer');
            assert.equal(options.signal, signal);
            return new Response('{"name":"Test"}');
        },
    );
    assert.equal(body, '{"name":"Test"}');
    for (const url of [
        'http://example.org/tool.json',
        'https://user:secret@example.org/',
        'https://example.org/#fragment',
    ])
        await assert.rejects(
            readStaticDefinition(url, signal, () => assert.fail('unexpected fetch')),
            /HTTPS/,
        );
    await assert.rejects(
        readStaticDefinition(
            'https://example.org/',
            signal,
            async () => new Response(new Uint8Array(1048577)),
        ),
        /exceeds/,
    );
    await assert.rejects(
        readStaticDefinition(
            'https://example.org/',
            signal,
            async () => new Response(new Uint8Array([255])),
        ),
        /encoded data|encoding/i,
    );
    await assert.rejects(
        readStaticDefinition(
            'https://example.org/',
            signal,
            async () => new Response('', { status: 404 }),
        ),
        /404/,
    );
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(
        readStaticDefinition(
            'https://example.org/',
            abort.signal,
            async () => new Response('data'),
        ),
        /abort/i,
    );
});
test('service recipe downloads share the static reader with an explicit byte limit', async () => {
    const signal = new AbortController().signal;
    const request = async () => new Response(new Uint8Array(1_500_000).fill(65));
    await assert.rejects(
        readStaticDefinition('https://example.org/recipe.json', signal, request),
        /exceeds/,
    );
    assert.equal(
        (await readStaticDefinition('https://example.org/recipe.json', signal, request, 2_000_000))
            .length,
        1_500_000,
    );
    await assert.rejects(
        readStaticDefinition(
            'https://example.org/recipe.json',
            signal,
            async () => new Response(new Uint8Array(2_000_001)),
            2_000_000,
        ),
        /exceeds/,
    );
});
test('manifest-declared model starters preserve working model definitions', () => {
    assert.deepEqual(modelStarters.map((m) => m.id).sort(), [
        'ast-audioset',
        'ast-commands',
        'audio-onnx',
        'bert-base-ner',
        'bert-fill-mask',
        'bge-small-en',
        'chelys',
        'depth-anything-small',
        'depth-anything-v2-small',
        'detections',
        'detr-resnet-50',
        'distilbert-extractive-qa',
        'distilbert-fill-mask',
        'distilbert-multilingual-sentiment',
        'distilbert-ner-multilingual',
        'distilbert-sst2',
        'distilbert-topic',
        'distilroberta-finance',
        'dit-documents',
        'dna-onnx',
        'fcn-resnet50-11',
        'finbert-financial',
        'fits-onnx',
        'flan-t5-small',
        'hsemotion-affect',
        'image',
        'kokoro-tts-wasm',
        'minilm-l12-v2',
        'minilm-l6-v2',
        'minilm-paraphrase-l3',
        'mnist-8',
        'mobilebert-topic',
        'mobilenet-plant-leaves',
        'mobilenetv2-10',
        'mobilenetv2-12',
        'mobilevit-imagenet',
        'mobilevit-quickdraw',
        'moonshine-tiny-wasm',
        'opus-de-en',
        'opus-en-de',
        'opus-en-es',
        'opus-en-fr',
        'opus-es-en',
        'opus-fr-en',
        'resnet101-v2-7',
        'resnet18-v2-7',
        'resnet34-v2-7',
        'resnet50-v2-7',
        'roberta-social-sentiment',
        'segformer-b0-ade20k',
        'segformer-b0-cityscapes',
        'segformer-b1-ade20k',
        'segformer-b1-cityscapes',
        'segformer-b2-ade20k',
        'segformer-b2-clothing',
        'segformer-face-parsing',
        'smollm2-135m-wasm',
        'squeezenet1-0-12',
        'squeezenet1-1-7',
        'supertonic-tts-wasm',
        'swin-food101',
        't5-small',
        'table-onnx',
        'table-transformer-detection',
        'table-transformer-structure',
        'tensor',
        'trocr-small-handwritten',
        'trocr-small-printed',
        'ueyes-msinet-1s-fp16',
        'ueyes-msinet-3s-fp16',
        'ueyes-msinet-3s-int8',
        'ueyes-msinet-7s-fp16',
        'vit-animals',
        'vit-bean-leaves',
        'vit-document-moire',
        'vit-instruments',
        'vit-vehicles',
        'wav2vec2-keywords',
        'whisper-tiny-wasm',
        'yolos-tiny',
        'yolox-nano',
        'yolox-small',
        'yolox-tiny',
    ]);
    const registry = createNodeRegistry();
    for (const starter of modelStarters) {
        const model = starter.create();
        assert.deepEqual(parseModel(JSON.stringify(model), registry), model);
        assert.deepEqual(starter.formats, model.formats);
    }
});
