// tests/integration/authoring/form-pages.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { receiveResponse, responsePublication } from '../../../app/src/experiments/transfer.js';
import { importForm, printedForm } from '../../../app/src/flows/form-import.js';
import { pagesProgram, programPages } from '../../../app/src/flows/form-pages.js';
import {
    formResponse,
    parseProtocolForm,
    readFormResponse,
} from '../../../app/src/flows/protocol-form.js';
import {
    connectedTemporalFlow,
    connectedTemporalPrograms,
    replaceConnectedTemporalProgram,
} from '../../../app/src/flows/temporal-graph.js';

const choice = { type: 'CHECKBOX', options: [{ value: 'Camera' }, { value: 'Range sensor' }] };
const google = {
    info: { title: 'Robot sensors' },
    items: [
        {
            title: 'Which sensors are available?',
            questionItem: { question: { required: true, choiceQuestion: choice } },
        },
        { title: 'Calibration', pageBreakItem: {} },
        {
            title: 'Describe your calibration procedure.',
            questionItem: {
                question: {
                    textQuestion: { paragraph: true },
                    grading: { pointValue: 3, correctAnswers: { answers: [{ value: 'private' }] } },
                },
            },
        },
        { title: 'Attach a diagram', questionItem: { question: { fileUploadQuestion: {} } } },
    ],
};
test('Google pages round trip through editable Flow blocks and preserve submitted choices', () => {
    const pages = importForm(google);
    assert.equal(pages.length, 2);
    assert.equal(pages[1].fields[0].points, 3);
    assert.equal(pages[1].fields[1].upload, 'file');
    assert.equal(JSON.stringify(pages).includes('private'), false);
    const flow = connectedTemporalFlow(
        {
            schemaVersion: 1,
            id: 'protocol',
            name: 'Protocol',
            group: 'environment',
            nodes: [],
            edges: [],
        },
        pagesProgram(pages),
    );
    const [invocation] = connectedTemporalPrograms(flow);
    assert.deepEqual(programPages(invocation.program), pages);
    const next = pages.map((page) => ({ ...page, transition: 'fade' }));
    const edited = replaceConnectedTemporalProgram(flow, invocation.root.id, pagesProgram(next));
    assert.deepEqual(programPages(connectedTemporalPrograms(edited)[0].program), next);
    const selected = { q1: JSON.stringify(['Camera']) };
    assert.deepEqual(readFormResponse(pages[0], formResponse(pages[0], selected)), selected);
    for (const q1 of [null, '[]', '["Laser"]', '["Camera","Camera"]'])
        assert.throws(() => formResponse(pages[0], { q1 }));
    assert.throws(() => pagesProgram([pages[0], pages[0]]));
    invocation.program.root.children[0].children[1].timeoutMs = 10;
    assert.equal(programPages(invocation.program), undefined);
});
test('Printed forms and SurveyJS import editable questions and reject conditional logic', () => {
    const pages = printedForm(['Robotics', '1. Topic *', 'Motion', 'Vision', '2. Comments']);
    assert.deepEqual(pages[0].fields[0].options, ['Motion', 'Vision']);
    assert.equal(pages[0].fields[0].required, true);
    assert.equal(pages[0].fields[1].type, 'text');
    assert.deepEqual(importForm({ schema: 'lyrelabs.forms/1', pages }), pages);
    assert.equal(
        importForm({ pages: [{ elements: [{ type: 'comment', title: 'Notes' }] }] })[0].fields[0]
            .type,
        'textarea',
    );
    assert.throws(() => importForm({ elements: [{ type: 'text', title: 'Age', visibleIf: 'x' }] }));
    assert.throws(() =>
        parseProtocolForm({
            ...pages[0],
            fields: [
                {
                    id: 'q',
                    label: 'Code',
                    type: 'textarea',
                    required: true,
                    source: { path: '../private.typ' },
                },
            ],
        }),
    );
});
test('File responses travel as verified chunks outside the response index', async () => {
    const file = {
        name: 'answer-' + crypto.randomUUID() + '.wav',
        mime: 'audio/wav',
        blob: new Blob([new Uint8Array(2100000), 'audio bytes']),
    };
    const data = { revision: 'r', attempt: 1, visits: [], complete: true, files: [file] };
    const { chunks, index, revision } = await responsePublication(
        data,
        new AbortController().signal,
    );
    assert.ok(index.size < 2000);
    const client = {
        async request(method, { objectId }) {
            if (method === 'getRevision')
                return { bytes: new Uint8Array(await index.arrayBuffer()) };
            assert.equal(method, 'getObject');
            return { blob: chunks.get(objectId) };
        },
    };
    const copy = await receiveResponse(client, 'trial', revision);
    assert.equal(copy.files[0].name, file.name);
    assert.deepEqual(await copy.files[0].blob.arrayBuffer(), await file.blob.arrayBuffer());
    chunks.set(chunks.keys().next().value, new Blob(['changed']));
    await assert.rejects(() => receiveResponse(client, 'trial', revision));
    await assert.rejects(() =>
        responsePublication({ ...data, files: [file, file] }, new AbortController().signal),
    );
});

test('Conditional pages use the same temporal runtime for either answer', async () => {
    const { runTemporalProgram } = await import('../../../app/src/flows/temporal-runtime.js');
    const { TemporalClock } = await import('../../../app/src/flows/temporal-clock.js');
    const pages = importForm({
        pages: [
            {
                elements: [
                    {
                        title: 'Present a project?',
                        name: 'present',
                        type: 'boolean',
                        isRequired: false,
                    },
                ],
            },
            { elements: [{ title: 'Project title', type: 'text' }] },
        ],
    });
    pages[1].when = { page: pages[0].id, field: 'q1', answer: 'Yes' };
    const routed = importForm({
        items: [
            {
                title: 'Present?',
                questionItem: {
                    question: {
                        required: true,
                        choiceQuestion: {
                            type: 'RADIO',
                            options: [
                                { value: 'Yes', goToSectionId: 'last' },
                                { value: 'No', goToAction: 'SUBMIT_FORM' },
                            ],
                        },
                    },
                },
            },
            { title: 'Extra', pageBreakItem: {} },
            { title: 'Detail', questionItem: { question: { textQuestion: {} } } },
            { title: 'Final', pageBreakItem: {}, itemId: 'last' },
            { title: 'Project', questionItem: { question: { textQuestion: {} } } },
        ],
    });
    for (const selected of [pages, routed]) {
        const program = pagesProgram(selected);
        assert.deepEqual(programPages(program), selected);
        for (const answer of selected === pages ? ['Yes', 'No', null] : ['Yes', 'No']) {
            const clock = new TemporalClock();
            const shown = [];
            const present = (action) => {
                const form = JSON.parse(action.args.form);
                const frame = shown.push(form.id);
                clock.publish({ frame }, [{ name: 'presentation.frame', value: frame }]);
                const observedRunMs = clock.read().runMs;
                setTimeout(
                    () =>
                        clock.publish({}, [
                            {
                                name: 'form.' + form.id + '.submitted',
                                value: formResponse(form, {
                                    q1: frame === 1 ? answer : 'Line follower',
                                }),
                            },
                        ]),
                    5,
                );
                return { frame, observedRunMs, callbackMs: observedRunMs };
            };
            await runTemporalProgram(
                program,
                clock,
                { actions: { 'form.present': present } },
                AbortSignal.timeout(2000),
            );
            assert.deepEqual(shown, answer === 'Yes' ? ['page1', selected.at(-1).id] : ['page1']);
        }
    }
});

test('Practice keys are opt-in, including unordered selections and numerical answers', async () => {
    const { gradeAnswer } = await import('../../../app/src/flows/protocol-form.js');
    const source = {
        questions: [
            {
                title: 'Sensors',
                type: 'Question.Choice',
                questionInfo: JSON.stringify({
                    Choices: ['IMU', 'Camera', 'LED'].map((Description) => ({
                        Description,
                        IsAnswerKey: Description !== 'LED',
                    })),
                    ChoiceType: 2,
                    Point: 3,
                }),
            },
        ],
    };
    assert.equal(importForm(source)[0].fields[0].correct, undefined);
    const field = importForm(source, true)[0].fields[0];
    assert.equal(gradeAnswer(field, '["Camera","IMU"]'), 3);
    assert.equal(gradeAnswer(field, '["Camera"]'), 0);
    assert.equal(
        gradeAnswer({ ...field, type: 'number', multiple: false, correct: ['0.75'] }, 0.75),
        3,
    );
    assert.equal(gradeAnswer(field, null), 0);
    assert.equal(
        importForm({
            fields: [
                {
                    type: 'multiple_choice',
                    title: 'Topic',
                    properties: { choices: [{ label: 'Motion' }, { label: 'Vision' }] },
                },
            ],
        })[0].fields[0].options[1],
        'Vision',
    );
});
test('Only safe participant navigation and completion links cross the display boundary', async () => {
    const { validDisplay, defaultDisplay } = await import(
        '../../../app/src/experiments/display.js'
    );
    const valid = (navigation) => validDisplay({ ...defaultDisplay, navigation });
    assert.ok(
        valid({
            destination: 'https://example.org/thank-you',
            align: 'stretch',
            translations: '{"ar":{"Start":"ابدأ"}}',
        }),
    );
    for (const destination of [
        'javascript:alert(1)',
        'data:text/html,abc',
        'https://user:pass@example.org',
        '/project',
    ])
        assert.ok(!valid({ destination }));
    assert.ok(!valid({ translations: '{"en":{"Start":[]}}' }));
    assert.ok(!valid({ projectId: 'hidden' }));
});

test('A Python practice answer records its source and the last output and rejects altered marks', () => {
    const field = {
        id: 'calculation',
        label: 'Calculate the distance.',
        type: 'textarea',
        required: true,
        source: { path: 'distance.py', compiler: 'python', format: 'text' },
        points: 2,
        correct: ['0.75'],
    };
    const form = parseProtocolForm({
        id: 'brakes',
        title: 'Braking distance',
        submitLabel: 'Finish',
        fields: [field],
    });
    const answer = { calculation: JSON.stringify({ source: 'print(3/4)', output: '0.75\n' }) };
    const data = JSON.parse(formResponse(form, answer));
    assert.equal(data.scores[0].earned, 2);
    assert.deepEqual(readFormResponse(form, JSON.stringify(data)), answer);
    data.scores[0].earned = 1;
    assert.throws(() => readFormResponse(form, JSON.stringify(data)));
    assert.throws(() => formResponse(form, { calculation: 'print(3/4)' }));
});

test('SurveyJS conditions resolve response values to displayed labels and preserve the matrix rows', () => {
    const pages = importForm({
        pages: [
            {
                elements: [
                    {
                        type: 'radiogroup',
                        name: 'robot',
                        title: 'Available?',
                        isRequired: true,
                        choices: [
                            { value: 'y', text: 'Yes' },
                            { value: 'n', text: 'No' },
                        ],
                    },
                ],
            },
            {
                visibleIf: "{robot} = 'y'",
                elements: [
                    {
                        type: 'matrix',
                        title: 'Sensors',
                        rows: ['IMU', 'Camera'],
                        columns: ['Ready', 'In repair'],
                    },
                ],
            },
        ],
    });
    assert.equal(pages[1].when.answer, 'Yes');
    assert.equal(pages[1].fields.length, 2);
    assert.deepEqual(programPages(pagesProgram(pages)), pages);
});
