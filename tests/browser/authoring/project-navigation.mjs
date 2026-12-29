// tests/browser/authoring/project-navigation.mjs
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState, Text } from '@codemirror/state';

import {
    languageForPath,
    languageTools,
    loadCodeLanguage,
} from '../../../src/components/common/code-editor/languages.js';
import {
    languageOutline,
    projectCompletion,
    projectTargets,
    referenceAt,
} from '../../../src/components/common/code-editor/local-navigation.js';

export async function verifyProjectNavigation(check) {
    const bibliography = [
        '@string{venue = "Journal"}',
        '@comment{ignore @article{hidden, author={Nobody}}}',
        '@Article{',
        '  alvarez-2024,',
        '  author = {Álvarez, L.},',
        '  title = {Cues in {HRI}}, year = 2024}',
        '@book(thompson, title = "Social signals")',
    ].join('\r\n');
    const files = new Map([
        [
            'paper/chapters/survey.tex',
            new Blob(['\\label{alvarez-2024}\n\\bibitem[Notes]{manual}']),
        ],
        ['paper/bib/library.bib', new Blob([bibliography])],
        ['paper/slides.html', new Blob(['<div>Page</div>\n<p id="answer">Response</p>'])],
    ]);
    const reads = new Map();
    const workspace = {
        current: () => true,
        paths: () => files.keys(),
        sourceIdentity: (p) => files.get(p),
        async read(path) {
            reads.set(path, (reads.get(path) ?? 0) + 1);
            return { path, original: await files.get(path).text() };
        },
    };
    const targets = async (path, source, token) =>
        projectTargets(
            workspace,
            path,
            await languageTools(languageForPath(path)),
            Text.of(source.split('\n')),
            source.indexOf(token) + 1,
        );
    files.set('src/lib.typ', new Blob(['= A <intro>']));
    for (const [path, source, token, expected] of [
        ['paper/main.typ', '#import "/src/lib.typ": *', 'lib', 'src/lib.typ'],
        ['paper/main.typ', 'let f = read("../src/lib.typ")', 'lib', 'src/lib.typ'],
        ['paper/main.typ', '#ref(<intro>)', 'intro', 'src/lib.typ'],
        ['paper/main.typ', '#image(\n  "slides.html")', 'slides', 'paper/slides.html'],
        ['paper/main.tex', '\\input chapters/survey', 'survey', 'paper/chapters/survey.tex'],
    ]) {
        const dest = await targets(path, source, token);
        check(dest.length === 1 && dest[0].path === expected, `Wrong file for ${source}`);
    }
    for (const [lang, source, expected] of [
        ['typst', '#link("https://example.org/a,b#sec")[link]', 'https://example.org/a,b#sec'],
        [
            'typst',
            '#import "@preview/based:0.2.0": *',
            'https://github.com/typst/packages/tree/main/packages/preview/based/0.2.0',
        ],
        ['latex', '\\href{https://example.org/}{title}', 'https://example.org/'],
        ['typst', '#link("javascript:alert(1)")', undefined],
    ]) {
        const hit = referenceAt(await languageTools(lang), Text.of([source]), source.indexOf(':'));
        check(hit?.url === expected, `Wrong link for ${source}`);
    }
    check(languageForPath('library.BIB') === 'bibtex', 'BibTeX extension');
    const entries = await languageOutline('bibtex', 'library.bib', bibliography);
    check(entries.map((item) => item.name).join(',') === 'alvarez-2024,thompson', 'BibTeX outline');
    check(
        entries[0].position.line === 3 && entries[0].position.character === 2,
        'BibTeX key position',
    );
    for (const [path, source, token] of [
        ['paper/main.tex', '\\parencite[see][14]{thompson, alvarez-2024}', 'alvarez'],
        ['paper/main.tex', '\\Citep*{alvarez-2024, thompson}', 'alvarez'],
        ['paper/main.tex', '\\cite{thompson,\n  alvarez-2024\n}', 'alvarez'],
        ['paper/main.tex', '\\cite{alvarez-2024,\n  thompson}', 'alvarez'],
        ['paper/main.typ', '#cite(\n  <alvarez-2024>\n)', 'alvarez'],
        ['paper/main.typ', '@alvarez-2024.', 'alvarez'],
        ['paper/main.typ', '#cite(<alvarez-2024>)', 'alvarez'],
        ['paper/main.qmd', '[@thompson; -@alvarez-2024]', 'alvarez'],
        ['paper/other.bib', 'crossref = {alvarez-2024}', 'alvarez'],
    ]) {
        const result = await targets(path, source, token);
        check(
            result.length === 1 &&
                result[0].position.line === 3 &&
                result[0].path === 'paper/bib/library.bib',
            `Resolve ${source} ${JSON.stringify(result)}`,
        );
    }
    check(reads.get('paper/bib/library.bib') === 1, 'Bibliography reread');
    for (const [path, source, expected, line] of [
        ['paper/main.tex', '\\ref{alvarez-2024}', 'paper/chapters/survey.tex', 0],
        ['paper/main.tex', '\\cite{manual}', 'paper/chapters/survey.tex', 1],
        ['paper/main.tex', '\\subfile{chapters/survey}', 'paper/chapters/survey.tex', 0],
        ['paper/main.typ', '#link(<label>)[Go]\n= Answer <label>', 'paper/main.typ', 1],
        ['paper/main.md', '[Go](slides.html#answer)', 'paper/slides.html', 1],
        ['paper/main.html', '<a href="slides.html#answer">Go</a>', 'paper/slides.html', 1],
    ]) {
        const result = await targets(
            path,
            source,
            source.includes('slides') ? 'slides' : source[0],
        );
        check(
            result.length === 1 && result[0].path === expected && result[0].position.line === line,
            `Local target ${source} ${JSON.stringify(result)}`,
        );
    }
    for (const [path, prefix] of [
        ['paper/main.tex', '\\textcite{thompson, alv'],
        ['paper/main.tex', '\\cite{thompson,\n    alv'],
        ['paper/main.typ', '#cite(\n    <alv'],
        ['paper/main.typ', '#cite(<alv'],
        ['paper/main.qmd', '[@alv'],
    ]) {
        const state = EditorState.create({ doc: prefix });
        const result = await projectCompletion(
            new CompletionContext(state, prefix.length, true),
            path,
            await languageTools(languageForPath(path)),
            workspace,
        );
        const option = result?.options.find((item) => item.label === 'alvarez-2024');
        check(
            result?.from === prefix.length - 3 &&
                option?.detail.includes('Álvarez') &&
                option.info.includes('Cues in HRI'),
            `Citation completion ${prefix}`,
        );
    }
    for (const [prefix, label] of [
        ['@ar', '@article'],
        ['@article{key,\n  aut', 'author'],
    ]) {
        const state = EditorState.create({
            doc: prefix,
            extensions: [await loadCodeLanguage('bibtex')],
        });
        const sources = state.languageDataAt('autocomplete', prefix.length);
        const result = await sources[0](new CompletionContext(state, prefix.length, true));
        check(
            result.options.some((option) => option.label === label),
            `BibTeX completion ${prefix}`,
        );
    }
    files.set('paper/bib/library.bib', new Blob(['@article{revised,title="Revised"}']));
    const updated = await targets('paper/main.tex', '\\cite{revised}', 'revised');
    check(updated.length === 1 && updated[0].position.line === 0, 'Stale bibliography after edit');
}
