// tests/browser/authoring/editor-syntax.mjs
import { CompletionContext } from '@codemirror/autocomplete';
import { foldable, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { latexLanguage } from 'codemirror-lang-latex';
import { typst_lezer } from 'codemirror-lang-typst/lezer';

import { unpackTree } from '../../../packages/ide-editor/background-language.js';
import { packTree } from '../../../packages/ide-editor/parser-worker.js';
import { pendingFolds } from '../../../packages/ide-editor/pending-folds.js';
import {
    createCodeEditor,
    loadCodeLanguage,
} from '../../../src/components/common/code-editor/runtime.js';

const samples = {
    latex: {
        name: 'LaTeX',
        text: String.raw`\documentclass{article}
\begin{document}
% source
\section{A heading}
A \textit{short} \textbf{example} \label{intro} \ref{intro}.
\end{document}`,
        prefix: '\\sec',
        completion: '\\section',
        replace: '\\sec',
    },
    typst: {
        name: 'Typst',
        text: '= A heading\n#let size = 12pt\n// source\n#text("Hello") <a>\n@a *bold* _italic_',
        prefix: '#fig',
        completion: 'figure',
        replace: 'fig',
    },
};

function luminance(color) {
    const [r, g, b] = color.match(/[\d.]+/g).map((n) => {
        const c = Number(n) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
}
function contrast(first, second) {
    const a = luminance(first);
    const b = luminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// Transfer the packed tree as a worker would. The original buffers must remain
// valid for the next incremental parse, including UTF-16 positions after emoji.
function verifyTreeTransfer(check, parser, sample) {
    const tree = parser.parse(`${sample} Δ😀漢字\n`.repeat(125));
    const packed = packTree(tree);
    const message = structuredClone(packed, {
        transfer: [packed.records.buffer, packed.tokens.buffer],
    });
    const copy = unpackTree(message, parser.nodeSet).cursor();
    const original = tree.cursor();
    for (;;) {
        check(
            copy.type === original.type && copy.from === original.from && copy.to === original.to,
            `Transferred syntax node at ${original.from}`,
        );
        if (!original.next()) break;
        check(copy.next(), 'Missing syntax node');
    }
    check(!copy.next(), 'Unexpected syntax node');
}

export async function verifySyntaxThemes(check) {
    const root = document.documentElement;
    const host = document.createElement('div');
    document.body.append(host);
    for (const [id, { name, text }] of Object.entries(samples)) {
        const { view, compartments, dispose, configure } = createCodeEditor(host, {
            value: text,
            label: name,
            onChange() {},
        });
        view.dispatch({
            effects: compartments.language.reconfigure(await loadCodeLanguage(id)),
            selection: { anchor: 0, head: text.length },
        });
        view.focus();
        await new Promise(requestAnimationFrame);
        check(syntaxTree(view.state).type.name === name, `${name} native grammar`);
        const colors = () =>
            new Set(
                [...host.querySelectorAll('.cm-line, .cm-line span')].map(
                    (node) => getComputedStyle(node).color,
                ),
            );
        const selection = host.querySelector('.cm-selectionBackground');
        check(!!selection, `${name} drawn selection`);
        for (const theme of [
            'dark',
            'light',
            'ocean-dark',
            'ocean-light',
            'paper-dark',
            'paper-light',
        ]) {
            root.classList.toggle('light', theme.endsWith('light'));
            root.dataset.theme = theme;
            const selected = getComputedStyle(selection).backgroundColor;
            const background = getComputedStyle(view.dom).backgroundColor;
            check(colors().size >= 6, `${name} syntax palette`);
            check(contrast(selected, background) > 1.2, `${theme} selection visibility`);
            for (const color of colors()) {
                check(
                    contrast(color, selected) >= 4.5,
                    `${theme} selected ${name} ${color} on ${selected}`,
                );
                check(
                    contrast(color, background) >= 4.5,
                    `${theme} normal ${name} ${color} on ${background}`,
                );
            }
        }
        const before = view.state;
        configure({ label: name });
        check(view.state === before, `${name} redundant editor reconfiguration`);
        const dispatch = view.dispatch;
        let count = 0;
        view.dispatch = (...args) => {
            count++;
            return dispatch.apply(view, args);
        };
        const monochrome = { syntaxHighlighting: false };
        configure({
            label: name,
            readOnly: true,
            preferences: monochrome,
            breakpointGutter: { points: [{ line: 1 }], toggle() {} },
        });
        check(
            count === 1 && view.state.readOnly && syntaxTree(view.state).type.name === name,
            `${name} options update must preserve the grammar in one transaction`,
        );
        view.dispatch = dispatch;
        check(colors().size === 1, `${name} syntax off`);
        let point;
        const current = view.state;
        configure({
            label: name,
            readOnly: true,
            preferences: monochrome,
            breakpointGutter: {
                points: [{ line: 1 }],
                toggle(line) {
                    point = line;
                },
            },
        });
        check(view.state === current, `${name} callback change must not rebuild extensions`);
        view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F9', bubbles: true }));
        check(
            point === view.state.doc.lineAt(view.state.selection.main.head).number,
            `${name} current breakpoint callback`,
        );
        const gutter = host.querySelector('.cm-breakpoints');
        point = undefined;
        for (const disabled of [true, false]) {
            configure({
                label: name,
                readOnly: true,
                preferences: monochrome,
                breakpointGutter: {
                    disabled,
                    points: [{ line: 1, verified: true }],
                    toggle(line) {
                        point = line;
                    },
                },
            });
            check(
                gutter && host.querySelector('.cm-breakpoints') === gutter,
                `${name} preserve the gutter on edit and save`,
            );
            check(
                !!gutter.querySelector('.code-breakpoint.verified') === !disabled,
                `${name} update breakpoint markers`,
            );
            view.contentDOM.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'F9', bubbles: true }),
            );
            check(
                (point === undefined) === disabled,
                `${name} respect disabled breakpoint shortcut`,
            );
        }
        configure({ label: name, preferences: { syntaxHighlighting: true } });
        check(!view.state.readOnly, `${name} writable again`);
        const foldColumn = host.querySelector('.cm-foldGutter');
        const width = foldColumn.getBoundingClientRect().width;
        view.dispatch({ changes: { from: 0, to: text.length, insert: 'Plain' } });
        check(
            width > 0 && foldColumn.getBoundingClientRect().width === width,
            `${name} keep the source aligned after deleting the last fold`,
        );
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
        view.dispatch({
            effects: compartments.language.reconfigure(await loadCodeLanguage(id, 'shiki')),
        });
        check(
            syntaxTree(view.state).type.name !== name && colors().size > 1,
            `${name} TextMate option`,
        );
        dispose();
    }
    root.classList.remove('light');
    delete root.dataset.theme;
    host.remove();
}

export async function verifyBackgroundGrammar(check, view, id) {
    const { name } = samples[id];
    for (let i = 0; i < 250 && !syntaxTreeAvailable(view.state); i++)
        await new Promise((resolve) => setTimeout(resolve, 30));
    const tree = syntaxTree(view.state);
    check(!view.state.field(pendingFolds), `${name} release the previous syntax snapshot`);
    const section = view.state.doc.line(101);
    const fold = foldable(view.state, section.from, section.to);
    if (id === 'latex') check(!!fold, 'Expected a foldable section');
    if (fold) {
        const changed = view.state.update({ changes: { from: 0, insert: 'intro\n' } }).state;
        const shifted = changed.update({ changes: { from: 0, insert: 'A ' } }).state;
        check(
            shifted.field(pendingFolds)?.read === changed.field(pendingFolds)?.read,
            `${name} use one snapshot across consecutive edits`,
        );
        const row = shifted.doc.line(102);
        const mapped = foldable(shifted, row.from, row.to);
        check(
            mapped?.from === fold.from + 8 && mapped.to === fold.to + 8,
            `${name} preserve unaffected folds during a burst of edits`,
        );
        const edited = shifted.update({ changes: { from: row.from + 1, insert: 'X' } }).state;
        check(
            !foldable(edited, row.from, row.to + 1),
            `${name} discard a fold after editing its heading`,
        );
        const replaced = shifted.update({
            changes: { from: 0, to: shifted.doc.length, insert: view.state.doc },
        }).state;
        check(!replaced.field(pendingFolds), `${name} release snapshot on replacement`);
    }
    check(syntaxTreeAvailable(view.state) && tree.type.name === name, `${name} background grammar`);
    check(
        tree.resolve(view.state.doc.line(29901).from, 1).name !== name,
        `${name} tokens beyond viewport`,
    );
}

export async function verifyPendingCompletion(check, view, id) {
    const { name, prefix, completion, replace } = samples[id];
    const end = view.state.doc.length;
    view.dispatch({ changes: { from: end, insert: `\n${prefix}` } });
    const pos = view.state.doc.length;
    const sources = view.state.languageDataAt('autocomplete', pos);
    const results = await Promise.all(
        sources.map((source) => source(new CompletionContext(view.state, pos, false))),
    );
    const result = results.find((r) => r?.options.some((option) => option.label === completion));
    check(
        result && view.state.sliceDoc(result.from, result.to ?? pos) === replace,
        `${name} completion position while parsing ${result?.from} ${pos}`,
    );
}

export async function verifyWorkerFallback(check) {
    verifyTreeTransfer(check, latexLanguage.parser, samples.latex.text);
    verifyTreeTransfer(check, typst_lezer().language.parser, samples.typst.text);
    const worker = window.Worker;
    const host = document.createElement('div');
    host.style.height = '180px';
    document.body.append(host);
    try {
        window.Worker = undefined;
        for (const [id, { name, text }] of Object.entries(samples)) {
            const value = `${text}\n`.repeat(1000);
            const { view, compartments, dispose } = createCodeEditor(host, {
                value,
                label: name,
                onChange() {},
            });
            try {
                view.dispatch({
                    effects: compartments.language.reconfigure(await loadCodeLanguage(id)),
                });
                const token = (pos) => {
                    const tree = syntaxTree(view.state);
                    return tree.type.name === name && tree.resolve(pos, 1).name !== name;
                };
                const visible = async (pos) => {
                    for (let i = 0; i < 90 && !token(pos); i++)
                        await new Promise(requestAnimationFrame);
                    check(token(pos), `${name} viewport fallback at ${pos}`);
                };
                await visible(0);
                const anchor = value.lastIndexOf(text);
                check(!token(anchor), `${name} bounded fallback`);
                view.dispatch({ selection: { anchor }, scrollIntoView: true });
                await visible(anchor);
            } finally {
                dispose();
            }
        }
    } finally {
        window.Worker = worker;
        host.remove();
    }
}

// Delay one genuine reply so the next edit has the same length but a new revision.
export async function verifyLanguageSwitch(check) {
    const WorkerClass = window.Worker;
    const host = document.createElement('div');
    document.body.append(host);
    const value = `${samples.typst.text}\n`.repeat(1000);
    const { view, compartments, dispose } = createCodeEditor(host, {
        value,
        label: 'language switch',
        onChange() {},
    });
    const active = new Set();
    let release;
    let started = 0;
    const transfers = [];
    const patches = [];
    window.Worker = class extends WorkerClass {
        constructor(...args) {
            super(...args);
            active.add(this);
            started++;
            if (started === 2)
                this.addEventListener(
                    'message',
                    (event) => {
                        event.stopImmediatePropagation();
                        release = () =>
                            this.dispatchEvent(new MessageEvent('message', { data: event.data }));
                    },
                    { once: true },
                );
        }
        postMessage(data, options) {
            if ('publish' in data) transfers.push(data.publish);
            if ('changes' in data) patches.push(data.changes);
            super.postMessage(data, options);
        }
        terminate() {
            active.delete(this);
            super.terminate();
        }
    };
    const waitFor = async (predicate) => {
        for (let i = 0; i < 250 && !predicate(); i++)
            await new Promise((resolve) => setTimeout(resolve, 20));
        check(predicate(), 'Worker response after language switch');
    };
    const load = async (id) => {
        const extension = id ? await loadCodeLanguage(id) : [];
        view.dispatch({ effects: compartments.language.reconfigure(extension) });
    };
    try {
        await load('latex');
        await waitFor(() => started === 1);
        await load();
        check(!active.size, 'Switching tabs terminates the previous worker');
        await load('typst');
        await waitFor(() => !!release);
        const key = (type) =>
            view.contentDOM.dispatchEvent(
                new KeyboardEvent(type, { key: 'x', code: 'KeyX', bubbles: true }),
            );
        key('keydown');
        view.dispatch({ changes: { from: 0, to: 1, insert: '#' } });
        view.dispatch({ changes: { from: value.length, insert: '\n#let value = 1' } });
        view.dispatch({ changes: { from: value.length, to: view.state.doc.length, insert: '' } });
        release();
        await new Promise((resolve) => setTimeout(resolve, 450));
        check(patches.length === 0, 'Hold the edit through the initial key repeat delay');
        key('keyup');
        await waitFor(() => syntaxTreeAvailable(view.state));
        check(
            patches.length === 1 && patches[0].map((part) => part.insert).join('') === '#',
            'Send only the changed text after the first worker revision',
        );
        check(
            transfers.length === 2 && !transfers[0] && transfers[1],
            'Transfer only the current syntax tree',
        );
        const tree = syntaxTree(view.state);
        check(
            tree.type.name === samples.typst.name && tree.resolve(0, 1).name === 'Hash',
            'Stale reply discarded after a same-length edit',
        );
        const tail = '\n#let caption = "α😀"\n#caption';
        view.dispatch({
            changes: [
                { from: 0, to: 1, insert: '=' },
                { from: value.length, insert: tail },
            ],
        });
        await waitFor(() => syntaxTreeAvailable(view.state));
        const next = syntaxTree(view.state);
        check(
            patches.length === 2 &&
                patches[1].length === 2 &&
                next.length === value.length + tail.length &&
                next.resolve(value.length + 1, 1).name === 'Hash',
            'Distant edits with Unicode preserve syntax offsets',
        );
    } finally {
        dispose();
        window.Worker = WorkerClass;
        host.remove();
    }
    check(active.size === 0, 'Disposing the editor terminates the worker');
}
