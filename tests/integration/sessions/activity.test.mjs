// tests/integration/sessions/activity.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    activityFor,
    addObservation,
    observationReferences,
    removeObservation,
    sceneDifference,
    setAttachment,
    validateActivity,
} from '../../../app/src/chat/activity.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';

const fixture = () => ({
    recipe: 'lyrelabs.attention-models',
    id: 'test',
    name: 'Document',
    kind: 'pdf',
    createdAt: new Date().toISOString(),
    events: [
        { id: 'before', x: 0.1, y: 0.2, timestamp: 10, page: 1 },
        { id: 'future', x: 0.2, y: 0.4, timestamp: 40, page: 1 },
        { id: 'different', x: 0.3, y: 0.6, timestamp: 5, page: 2 },
    ],
    regions: [],
    maps: [],
});
test('observation references preserve times and page identity', () => {
    const s = fixture();
    assert.deepEqual(observationReferences(s, 20, 1), ['before']);
    const item = addObservation(s, {
        kind: 'text',
        timeMs: 20,
        page: 1,
        label: 'Captured words',
        text: 'Hello world',
        referenceIds: ['before'],
    });
    setAttachment(s, item.id, true);
    assert.deepEqual(activityFor(s).selected, [item.id]);
    removeObservation(s, item.id);
    assert.equal(activityFor(s).selected.length, 0);
});
test('activity round-trips in archive, malformed screenshots rejected', async () => {
    const s = fixture();
    const item = addObservation(s, {
        kind: 'frame',
        timeMs: 20,
        page: 1,
        label: 'Frame',
        image: 'data:image/jpeg;base64,AAAA',
        referenceIds: ['before'],
    });
    setAttachment(s, item.id, true);
    const r = await unpackSession(await packSession(s));
    assert.deepEqual(r.context, s.context);
    assert.throws(() =>
        validateActivity({
            observations: [{ ...item, image: 'https://example.com/' }],
            selected: [],
        }),
    );
    assert.throws(() => validateActivity({ observations: [item, item], selected: [] }));
});
test('scene difference sampling is bounded and independent of attention', () => {
    assert.equal(sceneDifference([0, 0], [255, 255]), 1);
    assert.equal(sceneDifference([10, 20], [10, 20]), 0);
    assert.equal(sceneDifference(null, [0]), 1);
});
