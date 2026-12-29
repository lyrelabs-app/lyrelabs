// tests/integration/authoring/protocol-form.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { executeAcceptedFlow } from '../../../app/src/flows/execution.js';
import {
    formAction,
    formEvent,
    formFromAction,
    formResponse,
    parseProtocolForm,
    readFormResponse,
} from '../../../app/src/flows/protocol-form.js';
import { TemporalClock } from '../../../app/src/flows/temporal-clock.js';
import {
    protocolRecording,
    protocolSessionSource,
} from '../../../app/src/recipes/packages/lyrelabs.simulation/temporal-recording.js';
import {
    protocolReplayAt,
    readProtocolReplay,
} from '../../../app/src/recipes/packages/lyrelabs.simulation/temporal-replay.js';
import { packSession, unpackSession } from '../../../app/src/session/archive.js';
import { sourceCollection } from '../../../app/src/session/source-collection.js';
import {
    createViewerSession,
    viewerSessionSample,
} from '../../../app/src/session/viewer-session.js';
import {
    answers,
    questionnaire,
    questionnaireFixture,
    questionnaireFlow,
} from '../../fixtures/protocol-form-fixture.mjs';

test('form declaration and typed answers round-trip, rejecting invalid fields and bounds', () => {
    assert.deepEqual(formFromAction(formAction(questionnaire)), questionnaire);
    assert.deepEqual(
        readFormResponse(questionnaire, formResponse(questionnaire, answers)),
        answers,
    );
    for (const patch of [
        { rating: 0 },
        { rating: 8 },
        { rating: '4' },
        { choice: 'Other' },
        { confirmed: false },
        { confirmed: null },
        { comment: 'x'.repeat(1025) },
        { rating: null },
        { extra: 'x' },
    ])
        assert.throws(() => formResponse(questionnaire, { ...answers, ...patch }));
    assert.throws(
        () =>
            parseProtocolForm({
                ...questionnaire,
                fields: [questionnaire.fields[0], questionnaire.fields[0]],
            }),
        /duplicate/,
    );
    assert.throws(() =>
        parseProtocolForm({
            ...questionnaire,
            fields: [{ ...questionnaire.fields[0], id: 'constructor' }],
        }),
    );
    assert.throws(() =>
        readFormResponse(questionnaire, JSON.stringify({ form: 'other', values: answers })),
    );
});
test('form validates and retains exact schema in JS and JSON environment packages', async () => {
    for (const code of [true, false]) {
        const { preview } = await questionnaireFixture({ code });
        const form = JSON.parse(preview.flow.nodes[0].settings.program).root.children[0].children[0]
            .action;
        assert.deepEqual(formFromAction(form), questionnaire);
    }
});
test('invalid imported form fails before any execution', async () => {
    const flow = questionnaireFlow();
    const program = JSON.parse(flow.nodes[0].settings.program);
    program.root.children[0].children[0].action.args.form = '{}';
    flow.nodes[0].settings.program = JSON.stringify(program);
    await assert.rejects(() => questionnaireFixture({ flow }), /Invalid protocol form/);
});
test('form answers survive canonical run, field table and portable Session replay', async () => {
    const { preview, registry, source } = await questionnaireFixture();
    const clock = new TemporalClock();
    let frame = 0;
    let submission;
    const controller = new AbortController();
    try {
        const present = (a) => {
            clock.publish({ frame: ++frame }, [{ name: 'presentation.frame', value: frame }]);
            const observedRunMs = clock.read().runMs;
            if (a.name === 'form.present')
                submission = setTimeout(
                    () =>
                        clock.publish({}, [
                            {
                                name: formEvent(questionnaire),
                                value: formResponse(questionnaire, answers),
                            },
                        ]),
                    15,
                );
            return { frame, observedRunMs, callbackMs: observedRunMs };
        };
        const run = await executeAcceptedFlow(preview.flow, registry, controller.signal, {
            inputs: {},
            temporal: {
                create() {
                    return {
                        clock,
                        sharedClock: true,
                        host: { actions: { 'form.present': present, 'scene.present': present } },
                    };
                },
            },
        });
        const recording = protocolRecording(run, source);
        const csv = await recording.attachments
            .find((a) => a.name === 'protocol-forms.csv')
            .blob.text();
        assert.match(csv, /"rating","4"/);
        assert.match(csv, /"comment","null"/);
        const session = await createViewerSession(
            await protocolSessionSource(run, source),
            [],
            'Questionnaire',
        );
        const restored = await viewerSessionSample(await unpackSession(await packSession(session)));
        const replay = await readProtocolReplay(
            sourceCollection(restored).sources[1].sample,
            registry,
        );
        const start = replay.presentations[0].time;
        assert.deepEqual(protocolReplayAt(replay, start).form, questionnaire);
        assert.equal(protocolReplayAt(replay, start).formResponse, undefined);
        assert.deepEqual(
            protocolReplayAt(replay, replay.responses[0].event.runMs).formResponse,
            answers,
        );
        assert.equal(protocolReplayAt(replay, replay.presentations[1].time).form, undefined);
    } finally {
        clearTimeout(submission);
        controller.abort();
        clock.close();
    }
});
test('native form per-field grid layout preserves schema and typed answers', async () => {
    const form = {
        ...questionnaire,
        columns: 2,
        fields: questionnaire.fields.map((field, i) => ({
            ...field,
            grid: { column: (i % 2) + 1, span: 1, row: Math.floor(i / 2) + 1 },
        })),
    };
    assert.deepEqual(formFromAction(formAction(form)), form);
    assert.deepEqual(readFormResponse(form, formResponse(form, answers)), answers);
    assert.throws(
        () =>
            parseProtocolForm({
                ...form,
                fields: form.fields.map((f, i) =>
                    i === 1 ? { ...f, grid: form.fields[0].grid } : f,
                ),
            }),
        /Overlapping/,
    );
    assert.throws(() => parseProtocolForm({ ...form, columns: 1 }), /grid placement/);
    const { preview } = await questionnaireFixture({ flow: questionnaireFlow(form) });
    assert.deepEqual(
        formFromAction(
            JSON.parse(preview.flow.nodes[0].settings.program).root.children[0].children[0].action,
        ),
        form,
    );
});

test('positioned questions retain alignment and reject overlapping rows or mismatched viewers', () => {
    const first = {
        ...questionnaire.fields[0],
        align: 'start',
        grid: { column: 1, span: 10, row: 1, rows: 7 },
        viewers: [{ entity: 'plot', controls: false }],
        viewerLayout: [{ column: 0, columns: 24, row: 0, rows: 9 }],
    };
    const second = {
        ...questionnaire.fields[1],
        grid: { column: 11, span: 14, row: 1, rows: 7 },
    };
    const page = { ...questionnaire, columns: 24, align: 'center', fields: [first, second] };
    assert.deepEqual(formFromAction(formAction(page)), page);
    assert.throws(() => parseProtocolForm({ ...page, align: 'diagonal' }));
    assert.throws(() => parseProtocolForm({ ...page, fields: [{ ...first, viewers: [] }] }));
    assert.throws(
        () =>
            parseProtocolForm({
                ...page,
                fields: [first, { ...second, grid: { ...second.grid, column: 10, row: 7 } }],
            }),
        /Overlapping/,
    );
});
