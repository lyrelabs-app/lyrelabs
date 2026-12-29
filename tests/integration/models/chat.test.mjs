// tests/integration/models/chat.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    activityFor,
    addObservation,
    removeObservation,
    setAttachment,
    validateActivity,
} from '../../../app/src/chat/activity.js';
import { buildChatRequest, chatProfile } from '../../../app/src/chat/chat.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';

const makeSession = () => ({
    recipe: 'lyrelabs.attention-models',
    id: 'session',
    name: 'Example',
    kind: 'image',
    createdAt: new Date().toISOString(),
    events: [
        { id: 'first', trackId: 'model', timestamp: 20, x: 0.4, y: 0.7, duration: 210 },
        { id: 'unselected', trackId: 'human', timestamp: 50, x: 0.5, y: 0.2 },
    ],
    regions: [],
    tracks: [
        { id: 'model', name: 'Synthetic predictor', kind: 'heuristic' },
        { id: 'human', name: 'Measured', kind: 'measured' },
    ],
    maps: [],
});
const profile = chatProfile({
    endpoint: 'chat-test',
    model: 'test-model',
    vision: true,
});
const addFrame = (s) =>
    addObservation(s, {
        kind: 'frame',
        timeMs: 25,
        label: 'Frame',
        image: 'data:image/jpeg;base64,AAAA',
        referenceIds: ['first', 'unselected'],
    });
test('chat requires a service descriptor and model identifier', () => {
    assert.equal(profile.origin, 'service:chat-test');
    for (const endpoint of [
        'http://localhost:11434/v1',
        'https://example.test/v1',
        'file:///tmp',
        '',
    ])
        assert.throws(() => chatProfile({ endpoint, model: 'x' }));
    assert.throws(() => chatProfile({ endpoint: 'chat-test', model: '' }));
});
test('chat requests include only explicit observations and matching past fixation references', () => {
    const s = makeSession(),
        frame = addFrame(s);
    addObservation(s, {
        kind: 'text',
        timeMs: 25,
        label: 'Private',
        text: 'DO NOT SEND',
        referenceIds: [],
    });
    setAttachment(s, frame.id, true);
    const req = buildChatRequest(s, 'Explain.', profile);
    const payload = JSON.stringify(req.body);
    assert.ok(!payload.includes('DO NOT SEND'));
    assert.ok(!payload.includes('unselected'));
    assert.ok(payload.includes('heuristic'));
    assert.equal(req.audit.referenceCount, 1);
    assert.equal(req.audit.imageCount, 1);
    assert.equal(req.body.messages.at(-1).content[1].image_url.url, frame.image);
    const textOnly = buildChatRequest(s, 'Explain.', { ...profile, vision: false });
    assert.equal(textOnly.audit.imageCount, 0);
    assert.ok(!JSON.stringify(textOnly.body).includes('base64'));
    assert.equal(typeof textOnly.body.messages.at(-1).content, 'string');
});
test('saved conversation preserves audit and never reattaches old image automatically', async () => {
    const s = makeSession(),
        frame = addFrame(s);
    setAttachment(s, frame.id, true);
    const req = buildChatRequest(s, 'Question', profile),
        time = new Date().toISOString();
    activityFor(s).messages = [
        { role: 'user', text: req.prompt, time, audit: req.audit },
        { role: 'assistant', text: 'Answer', time, model: 'test-model' },
    ];
    validateActivity(s.context);
    assert.throws(() => removeObservation(s, frame.id));
    setAttachment(s, frame.id, false);
    const next = buildChatRequest(s, 'Follow-up', profile);
    assert.equal(next.audit.historyCount, 2);
    assert.ok(!JSON.stringify(next.body).includes('base64'));
    assert.equal(next.audit.attachmentIds.length, 0);
    const r = await unpackSession(await packSession(s));
    assert.deepEqual(r.context, s.context);
    assert.throws(() =>
        validateActivity({ ...s.context, messages: [{ role: 'assistant', text: 'bad', time }] }),
    );
});
