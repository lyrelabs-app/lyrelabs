// tests/browser/examples/project-gallery.browser.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';

import { t } from '../../../app/src/i18n.js';
import { withChromiumPage } from '../../helpers/browser-cdp.mjs';
import { loadStylesheet as stylesheet } from '../../helpers/stylesheet.mjs';

const esc = (value) =>
    String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
const jsx = (type, props = {}) => ({ type, props });
const fragment = Symbol('fragment');
function render(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (Array.isArray(node)) return node.map(render).join('');
    if (typeof node !== 'object') return esc(node);
    if (node.type === fragment) return render(node.props.children);
    if (typeof node.type === 'function') return render(node.type(node.props));
    const { children, ...props } = node.props;
    const attr = Object.entries(props)
        .filter(
            ([k, v]) =>
                !k.startsWith('on') &&
                k !== 'key' &&
                k !== 'ref' &&
                v !== undefined &&
                v !== null &&
                (v !== false || k.startsWith('aria-')) &&
                typeof v !== 'object',
        )
        .map(
            ([k, v]) =>
                ` ${k === 'className' ? 'class' : k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}="${esc(v === true && !k.startsWith('aria-') ? '' : v)}"`,
        )
        .join('')
        .replaceAll('view-box=', 'viewBox=');
    return `<${node.type}${attr}>${render(children)}</${node.type}>`;
}
const runtime = { jsx: jsx, jsxs: jsx, Fragment: fragment };
const mocks = {
    'react/jsx-runtime': runtime,
    react: {
        memo: (component) => component,
        useState(initial) {
            return [typeof initial === 'function' ? initial() : initial, () => {}];
        },
        useMemo(fn) {
            return fn();
        },
    },
};
function load(path, deps = {}) {
    const source = fs.readFileSync(path, 'utf8');
    const result = ts.transpileModule(source, {
        fileName: path,
        compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
        },
    });
    const module = { exports: {} };
    new Function('require', 'exports', 'module', result.outputText)(
        (id) => {
            if (id in deps) return deps[id];
            if (id in mocks) return mocks[id];
            throw Error(`Unknown fixture module ${id}`);
        },
        module.exports,
        module,
    );
    return module.exports;
}
const icons = load('src/components/common/Icons.tsx', {
    '../../app-config.js': await import('../../../app/src/app-config.js'),
    '../../workspace/icon-glyphs.js': await import('../../../app/src/workspace/icon-glyphs.js'),
});
const css = await stylesheet('src/styles/global.css');
const catalogue = await import('../../../app/src/projects/template-catalogue.js');
const entries = catalogue.parseProjectCatalogue(
    JSON.parse(await readFile('examples/projects/index.json', 'utf8')),
    'https://example.org/projects/index.json',
);
const orig = mocks.react.useState;
let i = 0;
mocks.react.useState = (initial) =>
    Array.isArray(initial) && ++i === 1
        ? [entries, () => {}]
        : initial === true
          ? [false, () => {}]
          : orig(initial);
mocks.react.useRef = () => ({ current: null });
mocks.react.useEffect = () => {};
mocks.react.useLayoutEffect = () => {};
const { ProjectTemplateGallery } = load('src/components/project/ProjectTemplateGallery.tsx', {
    '../../config.js': { config: {} },
    '../../services/notifications.js': { notify: () => {} },
    '../../i18n.js': { t },
    '../../projects/template-catalogue.js': catalogue,
    './ProjectMediaPreview.js': {},
    '../../settings/preferences.js': {},
    '../common/Icons.js': icons,
    '../common/useGridPageSize.js': load('src/components/common/useGridPageSize.ts'),
    '../common/IconButton.js': {
        IconButton: ({ icon, label, children, disabled }) =>
            jsx('button', {
                className: 'icon-button',
                disabled,
                children: [jsx(icons.Icon, { name: icon }), children ?? null],
                'aria-label': label,
            }),
    },
    '../common/Modal.js': {
        Modal: ({ title, children, className }) =>
            jsx('dialog', {
                className: `app-modal app-modal-wide ${className}`,
                open: true,
                children: [
                    jsx('header', {
                        className: 'modal-heading',
                        children: jsx('h2', { children: title }),
                    }),
                    jsx('div', { className: 'modal-content', children }),
                ],
            }),
    },
});
const markup = render(
    jsx(ProjectTemplateGallery, { userId: 'fixture', onClose: () => {}, onImport: () => {} }),
);
await withChromiumPage(async (page) => {
    await page.viewport(1100, 700);
    await page.document(
        `<!doctype html><html class="light"><head><style>${css}</style></head><body>${markup}</body></html>`,
    );
    await page.evaluate(
        "document.querySelector('dialog').close();document.querySelector('dialog').showModal();document.querySelector('.example-project-pagination select').value='18';true",
    );
    for (const light of [true, false])
        for (const width of [1100, 700, 360]) {
            await page.viewport(width, 700);
            const r = await page.evaluate(
                `(()=>{document.documentElement.classList.toggle('light',${light});const g=document.querySelector('.example-project-results'),f=document.querySelector('.example-project-filters'),p=document.querySelector('.example-project-pagination'),d=document.querySelector('dialog');g.scrollTop=0;const before=f.getBoundingClientRect().top,foot=p.getBoundingClientRect().top;g.scrollTop=500;return {count:g.querySelectorAll('.example-card').length,scroll:g.scrollTop,sticky:Math.abs(before-f.getBoundingClientRect().top)<1&&Math.abs(foot-p.getBoundingClientRect().top)<1,footer:p.getBoundingClientRect().bottom<=d.getBoundingClientRect().bottom,overflow:g.scrollWidth-g.clientWidth}})()`,
            );
            console.log({ light, width, ...r });
            assert.equal(r.count, 18);
            assert(r.scroll > 0);
            assert(r.sticky);
            assert(r.footer);
            assert(r.overflow <= 1);
            if (process.env.GALLERY_SCREENSHOT_DIR && width === 1100 && light)
                await writeFile(
                    join(process.env.GALLERY_SCREENSHOT_DIR, 'project-gallery-cp21.png'),
                    await page.screenshot(),
                );
        }
});
