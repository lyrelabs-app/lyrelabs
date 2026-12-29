// tests/browser/authoring/embedded-session.mjs
import { EditorView } from '@codemirror/view';

import { connectEditor } from '../../../src/compat/language-session.js';
import { languageTargets } from '../../../src/components/common/code-editor/language-targets.js';

function check(value, note) {
    if (!value) throw Error(note);
}

export async function embeddedRename(server, library, consumer) {
    const path = 'lib/report.qmd';
    const content = [
        '---',
        'title: review',
        '---',
        'Focal trial 🧭',
        '```{typescript}',
        'const trial = 21;',
        '```',
        'The trial task',
        '```{python}',
        'trial = 11',
        '```',
        '~~~ts',
        'const result = trial * 2;',
        '~~~',
    ];
    const original = content.join('\r\n');
    const editor = new EditorView({ doc: original, parent: document.body });
    const job = new AbortController();
    try {
        const [target] = await languageTargets([server], path, editor.state.doc);
        check(target?.embeddedLanguage === 'typescript', 'Embedded TypeScript unavailable');
        const session = await connectEditor(
            editor,
            path,
            target,
            { completion: true, definition: true, diagnostics: true, format: true },
            job.signal,
            () => !job.signal.aborted,
            () => job.abort(),
        );
        const files = [{ path, original, mime: 'text/markdown' }];
        check(!session.canMove, 'Move was offered for a virtual document');
        const select = (line) =>
            editor.dispatch({
                selection: {
                    anchor:
                        editor.state.doc.line(line + 1).from + content[line].indexOf('trial') + 1,
                },
            });
        select(7);
        check(!(await session.preview('response', files)).length, 'Host rename');
        select(12);
        const targets = await session.navigation.targets('definition', [path]);
        check(
            targets.some(
                (t) => t.path === path && t.position.line === 5 && t.position.character === 6,
            ),
            `Lost cross-cell definition ${JSON.stringify(targets)}`,
        );
        const refs = await session.navigation.targets('references', [path]);
        check(refs.length === 2, `Unexpected cross-cell references ${JSON.stringify(refs)}`);
        const [{ changes }] = await session.preview('response', files);
        const expected = content
            .map((line, i) => ([5, 12].includes(i) ? line.replace('trial', 'response') : line))
            .join('\r\n');
        check(
            changes.length === 1 && changes[0].path === path && changes[0].value === expected,
            `Embedded rename damaged host ${JSON.stringify(changes)}`,
        );
        const change = editor.state.doc.line(13);
        editor.dispatch({
            changes: { from: change.from, to: change.to, insert: 'const total = trial * 3;' },
        });
        session.save();
        const symbols = await session.navigation.targets('documentSymbol', [path]);
        check(
            symbols.some((t) => t.name === 'total' && t.position.line === 12),
            `Embedded synchronization ${JSON.stringify(symbols)}`,
        );
        const references = [
            '---',
            'title: measure',
            '---',
            '```ts',
            "import * as source from './sample';",
            'export const outcome = source.measure;',
            '```',
        ].join('\n');
        editor.dispatch({
            changes: { from: 0, to: editor.state.doc.length, insert: references },
            selection: { anchor: references.lastIndexOf('measure') + 2 },
        });
        const md = 'lib/appendix.md';
        const project = [
            { path, original: references, mime: 'text/markdown' },
            { path: md, original: references, mime: 'text/markdown' },
            { path: library.path, original: library.source, mime: 'text/plain' },
            { path: 'consumer.ts', original: consumer, mime: 'text/plain' },
        ];
        const [proposal] = await session.preview('observation', project);
        const expectedSource = references.replace('= source.measure;', '= source.observation;');
        const result = proposal?.changes ?? [];
        for (const file of [path, md])
            check(
                result.some((c) => c.path === file && c.value === expectedSource),
                `Missing embedded consumer ${file}: ${JSON.stringify(result)}`,
            );
        check(
            result.some(
                (c) =>
                    c.path === library.path &&
                    c.value === library.source.replaceAll('measure', 'observation'),
            ),
            `Lost native target ${JSON.stringify(result)}`,
        );
    } finally {
        job.abort();
        editor.destroy();
    }
}
