// tests/integration/workspace/capability-registry.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    appendChatAttachments,
    prepareChatAttachments,
} from '../../../app/src/chat/attachments.js';
import { browserChatModels } from '../../../app/src/chat/browser-models.js';
import { composeChatContent, validateChatContent } from '../../../app/src/chat/content.js';
import { createDataRegistry } from '../../../app/src/data/catalogue.js';
import { NodeRegistry } from '../../../app/src/flows/registry.js';
import { PluginRegistry } from '../../../app/src/plugin-host/registry.js';
import { PluginRuntime } from '../../../app/src/plugin-host/runtime.js';

const definition = { id: 'read', label: 'Read resource', args: '{id}', required: ['id'] };
function runtime(handler) {
    const registry = new PluginRegistry();
    const base = { name: 'Plugin', description: 'Test', apiVersion: 1, version: '1', icon: 'file' };
    registry.register({ ...base, id: 'resources', capabilities: [definition] });
    registry.register({ ...base, id: 'chat' });
    let loads = 0;
    const host = new PluginRuntime(
        registry,
        {
            resources: async () => {
                loads++;
                return { capabilities: { read: handler } };
            },
            chat: async () => ({}),
        },
        () => {},
    );
    const signal = new AbortController().signal;
    const context = {
        signal,
        catalogue: [],
        assets: new Map(),
        guard: () => signal.throwIfAborted(),
    };
    return { host, context, loads: () => loads };
}
test('plugin capabilities are discovered without loading a plugin and do not depend on Chat', async () => {
    const f = runtime(async (a) => JSON.stringify(a));
    f.host.setEnabled(['chat', 'resources']);
    assert.deepEqual(
        f.host.capabilities().map((d) => d.id),
        ['resources.read'],
    );
    assert.equal(f.loads(), 0);
    assert.equal(
        await f.host.invokeCapability('resources.read', { id: 'a' }, f.context),
        '{' + '"id":"a"}',
    );
    f.host.setEnabled(['resources']);
    assert.equal(f.host.capabilities().length, 1);
    assert.equal(f.loads(), 1);
    assert.equal(
        await f.host.invokeCapability('resources.read', { id: 'b' }, f.context),
        '{' + '"id":"b"}',
    );
    f.host.setEnabled([]);
    assert.deepEqual(f.host.capabilities(), []);
    await assert.rejects(f.host.invokeCapability('resources.read', {}, f.context));
});
test('disabling and re-enabling an owner aborts its previous invocation', async () => {
    let release, started;
    const entered = new Promise((r) => {
        started = r;
    });
    const f = runtime(async (_a, { signal, guard }) => {
        started();
        await new Promise((r) => {
            release = r;
        });
        assert(signal.aborted);
        guard();
        return '{}';
    });
    f.host.setEnabled(['resources']);
    const pending = f.host.invokeCapability('resources.read', { id: 'a' }, f.context);
    await entered;
    f.host.setEnabled([]);
    f.host.setEnabled(['resources']);
    release();
    await assert.rejects(pending);
});
test('browser completion discovery accepts a new recipe without model-specific core code', () => {
    const registry = new NodeRegistry(createDataRegistry());
    registry.register({
        id: 'test.chat',
        version: 1,
        name: 'Test',
        category: 'Model',
        inputs: [{ id: 'messages', type: 'json.object' }],
        outputs: [{ id: 'answer', type: 'text' }],
        defaults: {},
        validateSettings: () => true,
        execute: async () => ({}),
        chatCompletion: {
            input: 'messages',
            output: 'answer',
            limits: { messages: 10, messageCharacters: 100, contextCharacters: 1000 },
            models: [{ id: 'test-model', label: 'Test model', settings: {} }],
        },
    });
    assert.equal(browserChatModels(registry)[0].id, 'test.chat@1:test-model');
    assert.equal(browserChatModels(registry)[0].limits.messages, 10);
});
test('attachments include bounded text and vision parts while other modalities are references', async () => {
    const files = appendChatAttachments(
        [],
        [
            new File(['label,score\na,1'], 'scores.csv', { type: 'text/csv' }),
            new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0])], 'frame.png', {
                type: 'image/png',
            }),
            new File(['audio bytes'], 'audio.wav', { type: 'audio/wav' }),
            new File(['pdf bytes'], 'report.pdf', { type: 'application/pdf' }),
        ],
    );
    const signal = new AbortController().signal;
    const selected = await prepareChatAttachments(files, true, signal);
    assert.match(selected.text, /label,score/);
    assert.match(selected.text, /audio.wav/);
    assert(!selected.text.includes('audio bytes'));
    assert(!selected.text.includes('pdf bytes'));
    assert.equal(selected.images.length, 1);
    validateChatContent(composeChatContent('Inspect', selected.images), true);
    assert.throws(() => validateChatContent(composeChatContent('Inspect', selected.images), false));
    const refs = await prepareChatAttachments(
        files.map((f) => ({ ...f, includeContents: false })),
        true,
        signal,
    );
    assert(!refs.text.includes('label,score'));
    assert.deepEqual(refs.images, []);
    assert.match(refs.text, /reference/);
    const textOnly = await prepareChatAttachments(files, false, signal);
    assert.deepEqual(textOnly.images, []);
});
test('invalid attachments and remote image URLs fail closed', async () => {
    assert.throws(() =>
        appendChatAttachments(
            [],
            Array.from({ length: 5 }, () => new File(['a'], 'a.txt')),
        ),
    );
    const files = appendChatAttachments([], [new File(['bad'], 'a.png', { type: 'image/png' })]);
    await assert.rejects(prepareChatAttachments(files, true, new AbortController().signal));
    assert.throws(() =>
        validateChatContent(
            [
                { type: 'text', text: 'x' },
                { type: 'image_url', image_url: { url: 'https://example.com/image.png' } },
            ],
            true,
        ),
    );
});
