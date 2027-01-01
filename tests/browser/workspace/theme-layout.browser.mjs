// tests/browser/workspace/theme-layout.browser.mjs
import assert from 'node:assert/strict';
import { build } from 'esbuild';

import { withChromiumPage } from '../../helpers/browser-cdp.mjs';
import { loadStylesheet } from '../../helpers/stylesheet.mjs';

const css = await loadStylesheet('src/styles/global.css');
const { outputFiles } = await build({
    bundle: true,
    platform: 'browser',
    write: false,
    minify: true,
    format: 'iife',
    jsx: 'automatic',
    stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
        import {CountedIcon} from './src/components/common/CountedIcon.tsx';
        import {Icon} from './src/components/common/Icons.tsx';
        import {createRoot} from 'react-dom/client';
        import {useState, useRef, useSyncExternalStore} from 'react';
        import {applyAppearance, applyTheme, applyLayout, activeLayout, watchLayout, themes} from './src/settings/themes.ts';
        import {layoutSlots} from './src/catalogue/generated/theme-slots.tsx';
        applyAppearance({theme:'dark', layout:'auto'});
        Object.assign(window,{applyLayout, applyTheme, themes});
        function Shell() {
            const [expanded, setExpanded] = useState(false);
            const [page, setPage] = useState('Plugins');
            const sidebar = useRef(null);
            const toggle = () => setExpanded(value => !value);
            const Navigation = layoutSlots[useSyncExternalStore(watchLayout, activeLayout)]?.Navigation;
            return <div className={expanded?'shell sidebar-expanded':'shell'}>
                <aside className="sidebar" ref={sidebar}>
                    {Navigation && <Navigation sidebar={sidebar} expanded={expanded} toggle={toggle} activePage={page} />}
                    <div className="brand sidebar-brand"><button className="sidebar-toggle" onClick={toggle}>Menu</button></div>
                    <nav>{['Explore','Sessions','Datasets','Environments','Models','Evaluation','Flows','IDE','Plugins'].map(label =>
                        <button key={label} className={'nav'+(label===page?' active':'')} aria-current={label===page?'page':undefined} onClick={() => setPage(label)}>
                            <CountedIcon icon="chat" count={label==='IDE'?127:0}/><span>{label}</span>
                        </button>)}</nav>
                    <div className="sidebar-utilities"><button>Theme</button></div>
                    <div className="sidebar-foot"><button>Browser storage</button></div>
                </aside>
                <div className="workspace-main">
                    <header className="project-bar"><button className="project-back icon-button"><Icon name="project-library"/><span className="command-label">Projects</span></button><strong>Project</strong>{[0,1,99,127].map(count=><button key={count} className="icon-button icon-only"><CountedIcon icon="bell" count={count}/></button>)}</header>
                    <main className="workspace-scroll workspace-pages"><section className="page"><div className="panel">{page}</div></section></main>
                </div>
            </div>;
        }
        createRoot(document.getElementById('root')).render(<Shell />);
    `,
    },
});

await withChromiumPage(async (page) => {
    await page.viewport(390, 820);
    await page.document(`<!doctype html><style>${css}</style><div id="root"></div>`);
    await page.evaluate(`${outputFiles[0].text};true`);
    const paint = () =>
        page.evaluate(
            'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
        );
    await paint();
    const layout = () => page.evaluate('document.documentElement.dataset.layout');
    assert.equal(await layout(), 'lyrelabs-mobile');
    const fit = () =>
        page.evaluate(`(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect();
        const viewport = box('.workspace-main'), nav = box('.sidebar'), current = box('.nav.active');
        const strip = box('.sidebar nav');
        return viewport.width === innerWidth && viewport.bottom === nav.top && nav.bottom === innerHeight &&
            current.top >= nav.top && current.bottom <= nav.bottom &&
            current.left >= strip.left - 1 && current.right <= strip.right + 1 &&
            current.height >= 44 && current.width >= 44 && document.documentElement.scrollWidth === innerWidth;
    })()`);
    assert.ok(await fit());
    const centered = await page.evaluate(`(() => {
        const button = document.querySelector('.project-back');
        const icon = button.querySelector('svg').getBoundingClientRect();
        const bounds = button.getBoundingClientRect();
        const current = document.querySelector('.nav.active');
        return Math.abs(icon.left + icon.width / 2 - bounds.left - bounds.width / 2) < 1 &&
            current.innerText.trim() === 'Plugins';
    })()`);
    assert.ok(centered, 'Project icon is off centre or navigation label is hidden');
    for (const dir of ['rtl', 'ltr']) {
        await page.evaluate(`document.documentElement.dir='${dir}'`);
        for (const index of [0, 4, 8]) {
            await page.evaluate(`document.querySelectorAll('.sidebar nav .nav')[${index}].click()`);
            await paint();
            assert.ok(await fit(), `Selected navigation item ${index} clipped in ${dir}`);
        }
    }
    await page.evaluate("document.querySelector('.sidebar-toggle').click()");
    await paint();
    assert.ok(await page.evaluate("document.querySelector('.sidebar-foot').offsetHeight > 0"));
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
    await paint();
    assert.ok(await fit());
    const badgeFailures = await page.evaluate(`themes.filter(({id})=>{
        applyTheme(id);
        const badges=[...document.querySelectorAll('.notification-count')];
        return badges.map(b=>b.textContent).join(',')!=='99+,1,99,99+' || badges.some(b=>{
            const button=b.closest('button').getBoundingClientRect(), r=b.getBoundingClientRect();
            return r.width<r.height || r.top<button.top || r.bottom>button.bottom ||
                r.left<button.left || r.right>button.right || b.scrollHeight>b.clientHeight ||
                b.scrollWidth>b.clientWidth;
        });
    }).map(t=>t.id)`);
    assert.deepEqual(badgeFailures, []);
    const errors = await page.evaluate(`themes.filter(({id, light}) => {
        applyTheme(id);
        const root = document.documentElement, css = getComputedStyle(root);
        return root.dataset.layout !== 'lyrelabs-mobile' || root.dataset.theme !== id ||
            css.colorScheme !== (light?'light':'dark') || !css.getPropertyValue('--accent');
    })`);
    assert.deepEqual(errors, []);
    assert.ok(
        await page.evaluate(`themes.filter(t => t.accessibility.endsWith('anopia')).every(({id}) => {
        applyTheme(id);
        const css = getComputedStyle(document.documentElement);
        const token = name => css.getPropertyValue(name).trim();
        return token('--code-diff-added') === token('--success') && token('--code-operator') === token('--danger');
    })`),
    );
    await page.evaluate("applyTheme('protanopia')");
    for (const width of [320, 768, 769, 1200, 375]) {
        await page.viewport(width, 840);
        await paint();
        assert.equal(await layout(), width <= 768 ? 'lyrelabs-mobile' : 'lyrelabs-desktop');
        assert.equal(await page.evaluate('document.documentElement.dataset.theme'), 'protanopia');
        if (width <= 768) assert.ok(await fit());
    }
    await page.evaluate(`document.querySelector('main').outerHTML =
        '<main class="workspace-scroll catalogue-main"><div class="catalogue-content">' +
        '<header class="workspace-bar">All projects</header><div class="panel catalogue-panel">' +
        '<div class="catalogue-toolbar"><input><select><option>All groups</option></select></div>' +
        '<div class="catalogue-list-heading"><label class="check-control">1 selected</label></div>' +
        '<div class="catalogue-list-scroll"><div class="project-card">Project</div></div>' +
        '</div></div></main>'`);
    for (const [width, height] of [
        [320, 568],
        [700, 330],
        [412, 700],
        [1200, 820],
    ]) {
        await page.viewport(width, height);
        await paint();
        assert.ok(
            await page.evaluate(`(() => {
            const list = document.querySelector('.catalogue-list-scroll');
            const card = list.firstElementChild;
            card.scrollIntoView({block:'nearest'});
            const rect = card.getBoundingClientRect();
            return list.clientHeight > 0 && rect.top >= 0 &&
                rect.bottom <= document.querySelector('.workspace-main').getBoundingClientRect().bottom &&
                document.documentElement.scrollHeight === innerHeight;
        })()`),
            `Project list clipped at ${width} × ${height}`,
        );
    }
    await page.evaluate("applyLayout('lyrelabs-compact');true");
    await page.viewport(1200, 840);
    await paint();
    assert.equal(await layout(), 'lyrelabs-compact');
    console.log('Mobile navigation, automatic and fixed layouts and palette inheritance passed.');
});
