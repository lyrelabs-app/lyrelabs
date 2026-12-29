// tests/browser/authoring/embedded-languages.mjs
import { CompletionContext } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { EditorState, Text } from '@codemirror/state';

import { embeddedLanguage } from '../../../packages/ide-editor/embedded.js';
import {
    projectedPlanner,
    projectedTransport,
    projection,
} from '../../../src/compat/embedded-session.js';
import {
    languageTools,
    loadCodeLanguage,
} from '../../../src/components/common/code-editor/languages.js';
import { languageOutline } from '../../../src/components/common/code-editor/local-navigation.js';

async function choices(state, pos) {
    const context = new CompletionContext(state, pos, true);
    const options = [];
    for (const complete of state.languageDataAt('autocomplete', pos)) {
        const result = await complete(context);
        if (result) options.push(...result.options.map((o) => o.label));
    }
    return options;
}

export async function verifyEmbedded(check) {
    const source = [
        '# Analysis',
        '```{python}',
        '# This is a comment',
        'def observations(n):',
        '    return n',
        'obs',
        '```',
        '## Results',
        '~~~{r}',
        'latency <- function() 12',
        '~~~',
    ];
    for (const [language, path, input, expected] of [
        ['markdown', 'study.qmd', source, ['Analysis', 'observations', 'Results', 'latency']],
        [
            'org',
            'study.org',
            [
                '* Trial',
                '** Example',
                '#+begin_src python',
                'def trial():',
                '    return 3',
                '#+end_src',
                '*** Conclusion',
            ],
            ['Trial', 'Example', 'trial', 'Conclusion'],
        ],
        [
            'asciidoc',
            'study.adoc',
            [
                '= Report',
                '== Observations',
                '[source,python]',
                '----',
                'def trial():',
                '    return 3',
                '----',
                '',
                '== Results',
            ],
            ['Report', 'Observations', 'trial', 'Results'],
        ],
        [
            'context',
            'book.mkiv',
            ['\\chapter{Part}', '\\section{Trial}', '\\startsubsection[title={Data}]'],
            ['Part', 'Trial', 'Data'],
        ],
        [
            'sile',
            'article.sil',
            ['\\chapter{Intro}', '\\section{Design}', '\\subsection{Test}'],
            ['Intro', 'Design', 'Test'],
        ],
        [
            'pretext',
            'chapter.ptx',
            ['<section xml:id="test">', '<title>Results</title>', '</section>'],
            ['Results'],
        ],
    ]) {
        const doc = Text.of(input);
        const outline = await languageOutline(language, path, doc);
        if (input.some((line) => line.startsWith('def '))) {
            const tools = await languageTools(language);
            const virtual = projection(doc, tools.regions, 'python');
            check(
                virtual.text.includes('def ') &&
                    !/Analysis|Report|Example|Conclusion|begin_src|end_src|Observations|latency|~~~/.test(
                        virtual.text,
                    ),
                `${language} leaked host or foreign cell: ${virtual.text}`,
            );
        }
        check(
            outline.map((item) => item.name).join() === expected.join(),
            `${language} structure ${JSON.stringify(outline)}`,
        );
        check(
            !outline[1] || outline[1].level === 1,
            `${language} hierarchy ${JSON.stringify(outline)}`,
        );
        const revised = doc.replace(0, 0, Text.of(['', '']));
        const moved = await languageOutline(language, path, revised);
        check(
            moved.at(-1).position.line === outline.at(-1).position.line + 1,
            `${language} moved headings`,
        );
    }
    await testProjection(check);
    const doc = source.join('\n');
    const support = await embeddedLanguage('py').load();
    for (const grammar of ['auto', 'textmate']) {
        const extensions = await loadCodeLanguage('markdown', grammar, () => ({
            path: 'report.qmd',
        }));
        let state = EditorState.create({ doc, extensions });
        const pos = doc.indexOf('\nobs') + 4;
        ensureSyntaxTree(state, doc.length, 5000);
        state = state.update({}).state;
        check(
            support.language.isActiveAt(state, pos),
            `${grammar} nested python parser: ${syntaxTree(state)}`,
        );
        const options = await choices(state, pos);
        check(
            options.includes('observations') && options.includes('function'),
            `${grammar} nested symbols: ${syntaxTree(state)}`,
        );
        check(!options.includes('python'), `${grammar} host snippet in code cell`);
        check(
            state.languageDataAt('commentTokens', pos).some((t) => t.line === '#'),
            `${grammar} nested comment tokens`,
        );
        const start = doc.indexOf('observations');
        state = state.update({
            changes: { from: start, to: start + 'observations'.length, insert: 'observe' },
        }).state;
        ensureSyntaxTree(state, state.doc.length, 5000);
        state = state.update({}).state;
        const updated = await choices(state, state.doc.line(6).to);
        check(
            updated.includes('observe') && !updated.includes('observations'),
            `${grammar} stale symbol after edit`,
        );
        check(
            !support.language.isActiveAt(state, state.doc.line(8).to),
            `${grammar} leaked language after closing fence`,
        );
    }
    const script = 'function driftRate() { return 1 }\ndri';
    const state = EditorState.create({
        doc: script,
        extensions: await loadCodeLanguage('javascript', 'textmate'),
    });
    const options = await choices(state, script.length);
    check(
        options.includes('driftRate'),
        `TextMate local declaration ${JSON.stringify(options.slice(0, 8))}`,
    );
}

async function testProjection(check) {
    const html = await languageTools('html');
    const inline =
        '<p>🤖 Private</p><script>const total=2;</script><style>body{color:blue}</style>';
    const script = projection(Text.of([inline]), html.regions, 'javascript');
    check(
        script.text.indexOf('const') === inline.indexOf('const') &&
            !/Private|blue/.test(script.text),
        'HTML inline projection',
    );
    const { regions } = await languageTools('markdown');
    const source = 'A private note\r\n```{python}\r\nold=1\r\n```\r\nprivate again';
    const snapshot = (source) => projection(Text.of(source.split(/\r?\n/)), regions, 'python');
    let current = snapshot(source);
    const uri = 'file:///study.qmd.lyrelabs.py';
    const path = 'file:///study.qmd';
    const plan = projectedPlanner(new Map([[uri, path]]));
    const sources = new Map([
        [
            path,
            {
                original: source,
                path: 'study.qmd',
                mime: 'text/markdown',
                version: 2,
                checkEdits: (source, edits) => snapshot(source).validate(edits),
            },
        ],
    ]);
    const replace = (line, newText = 'trial') => ({
        range: { start: { line, character: 0 }, end: { line, character: 3 } },
        newText,
    });
    const changes = plan(
        sources,
        { documentChanges: [{ textDocument: { uri, version: 2 }, edits: [replace(2)] }] },
        'file:///',
    );
    check(
        changes.length === 1 &&
            changes[0].path === 'study.qmd' &&
            changes[0].value === source.replace('old', 'trial'),
        'Projected workspace edit',
    );
    for (const edit of [
        { changes: { [uri]: [replace(0)] } },
        { changes: { [path]: [replace(2)] } },
        { changes: { [uri]: [replace(2, '```\n')] } },
        { documentChanges: [{ textDocument: { uri, version: 1 }, edits: [replace(2)] }] },
        { documentChanges: [{ kind: 'delete', uri }] },
    ]) {
        let rejected = false;
        try {
            plan(sources, edit, 'file:///');
        } catch {
            rejected = true;
        }
        check(rejected, `Invalid host edit accepted: ${JSON.stringify(edit)}`);
    }
    const abort = new AbortController();
    const sent = [],
        received = [];
    let reply;
    const transport = projectedTransport(
        {
            send: (text) => sent.push(JSON.parse(text)),
            subscribe: (f) => {
                reply = (value) => f(JSON.stringify(value));
            },
            unsubscribe: () => {},
        },
        uri,
        { active: () => current },
        abort.signal,
    );
    transport.subscribe((text) => received.push(JSON.parse(text)));
    const request = (method, id, extra = {}) =>
        transport.send(
            JSON.stringify({
                jsonrpc: '2.0',
                method: `textDocument/${method}`,
                id,
                params: {
                    textDocument: { uri, ...(method === 'didOpen' ? { text: source } : {}) },
                    ...extra,
                },
            }),
        );
    request('didOpen');
    request('hover', 1, { position: { line: 0, character: 0 } });
    await Promise.resolve();
    check(sent.length === 1 && received[0]?.result === null, 'Hover outside code cell');
    request('completion', 2, { position: { line: 2, character: 3 } });
    reply({
        id: 2,
        result: [
            { label: 'value', textEdit: replace(2) },
            { label: 'bad', additionalTextEdits: [replace(0)] },
        ],
    });
    check(
        received.at(-1).result.length === 1 && received.at(-1).result[0].label === 'value',
        'Unsafe completion',
    );
    request('completion', 4, { position: { line: 2, character: 3 } });
    reply({
        id: 4,
        result: {
            isIncomplete: true,
            itemDefaults: { editRange: replace(0).range },
            items: [{ label: 'bad' }, { label: 'safe', textEdit: replace(2) }],
        },
    });
    const filtered = received.at(-1).result;
    check(
        filtered.isIncomplete && filtered.items.length === 1 && filtered.items[0].label === 'safe',
        'Unsafe shared completion range',
    );
    request('formatting', 3);
    reply({
        id: 3,
        result: [
            {
                range: { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } },
                newText: current.text.replace('old', 'trial'),
            },
        ],
    });
    check(received.at(-1).result[0]?.range.start.line === 2, 'Whole document formatting');
    current = snapshot(source.replace('old', 'new'));
    request('didChange', undefined, {
        contentChanges: [{ text: 'private', range: replace(2).range }],
    });
    request('didSave', undefined, { text: source });
    check(
        !JSON.stringify(sent).includes('private') &&
            sent[0].params.textDocument.text.includes('old') &&
            sent.at(-1).params.text.includes('new'),
        'Leaked host text',
    );
    check(sent.at(-2).params.contentChanges[0].text === 'new', 'Projected incremental update');
    abort.abort();
}
